import { query } from '../../config/db';
import { env } from '../../config/env';
import { AuthUser } from '../../middleware/auth';
import { AppError } from '../../middleware/errorHandler';
import { assertOrderReadAccess, OrderRow } from '../orders/orders.service';
import {
  DelayClassification,
  toolClassifyDelayReason,
  toolGetOrderStatus,
  toolGetOrderTimeline,
  toolGetRiderLocationAndEta,
} from './support.tools';

interface ToolTraceEntry {
  tool: string;
  result: unknown;
}

interface OpenAiToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

interface OpenAiChatResponse {
  choices?: Array<{
    message?: {
      role: string;
      content: string | null;
      tool_calls?: OpenAiToolCall[];
    };
  }>;
}

interface GeminiPart {
  text?: string;
  functionCall?: {
    name: string;
    args?: Record<string, unknown>;
  };
  functionResponse?: {
    name: string;
    response: Record<string, unknown>;
  };
}

interface GeminiResponse {
  candidates?: Array<{
    content?: {
      role?: string;
      parts?: GeminiPart[];
    };
  }>;
  error?: { message?: string; status?: string };
}

const SYSTEM_INSTRUCTION =
  'You are Tomato Live customer support. You MUST call the provided tools to read real order status, timeline, rider ETA, and delay classification before answering. Never invent or guess any status, timestamp, ETA, or delay reason. Always cite the exact status from tool outputs and keep answers concise.';

const TOOL_SPECS = [
  {
    name: 'get_order_status',
    description: 'Fetch the exact current order status, payment status, and timestamps from PostgreSQL.',
  },
  {
    name: 'get_order_timeline',
    description: 'Fetch chronological order events (status changes, payment webhook, rider offers).',
  },
  {
    name: 'get_rider_location_and_eta',
    description: 'Fetch the assigned rider online status, cached live GPS location, distance, and ETA.',
  },
  {
    name: 'classify_delay_reason',
    description: 'Classify whether an order is delayed and return the exact ops delay category and evidence.',
  },
];

const OPENAI_TOOL_DEFINITIONS = TOOL_SPECS.map((t) => ({
  type: 'function',
  function: {
    name: t.name,
    description: t.description,
    parameters: {
      type: 'object',
      properties: { order_id: { type: 'string' } },
      required: ['order_id'],
    },
  },
}));

const GEMINI_FUNCTION_DECLARATIONS = TOOL_SPECS.map((t) => ({
  name: t.name,
  description: t.description,
  parameters: {
    type: 'OBJECT',
    properties: { order_id: { type: 'STRING' } },
    required: ['order_id'],
  },
}));

async function executeToolByName(name: string, orderId: string): Promise<unknown> {
  switch (name) {
    case 'get_order_status':
      return toolGetOrderStatus(orderId);
    case 'get_order_timeline':
      return toolGetOrderTimeline(orderId);
    case 'get_rider_location_and_eta':
      return toolGetRiderLocationAndEta(orderId);
    case 'classify_delay_reason':
      return toolClassifyDelayReason(orderId);
    default:
      return { error: `Unknown tool: ${name}` };
  }
}

function buildGroundedAnswer(
  question: string,
  statusData: Awaited<ReturnType<typeof toolGetOrderStatus>>,
  locData: Awaited<ReturnType<typeof toolGetRiderLocationAndEta>>,
  delay: DelayClassification,
): string {
  if (!statusData) {
    return 'I could not find this order in our system.';
  }

  const lower = question.toLowerCase();
  const askingWhyLate =
    lower.includes('late') || lower.includes('delay') || lower.includes('why') || lower.includes('slow');

  const statusLine = `Your order is currently **${statusData.status}** (payment status: **${statusData.payment_status}**).`;
  const etaLine =
    statusData.status === 'DELIVERED'
      ? 'It has already been delivered.'
      : statusData.status === 'CANCELLED'
        ? `It was cancelled${statusData.cancelled_reason ? ` (reason: ${statusData.cancelled_reason})` : ''}.`
        : locData?.eta_minutes !== null && locData?.eta_minutes !== undefined
          ? `Estimated arrival is about **${locData.eta_minutes} minute(s)**${locData.rider_assigned ? (locData.rider_online ? ' (rider is online).' : ' (rider is currently offline — no ping in the last 60s).') : ' (no rider assigned yet).'}`
          : 'Live ETA is currently unavailable because no recent rider GPS coordinate is cached.';

  if (askingWhyLate) {
    return `${statusLine} Delay assessment (**${delay.category}**): ${delay.summary} ${etaLine}`;
  }

  return `${statusLine} ${etaLine} ${delay.is_delayed ? `Note (${delay.category}): ${delay.summary}` : ''}`.trim();
}

async function runGeminiToolLoop(
  orderId: string,
  question: string,
): Promise<{ answer: string; toolTrace: ToolTraceEntry[] } | null> {
  if (!env.GEMINI_API_KEY) {
    return null;
  }

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(env.GEMINI_MODEL)}:generateContent`;
  const toolTrace: ToolTraceEntry[] = [];
  const contents: Array<{ role: string; parts: GeminiPart[] }> = [
    { role: 'user', parts: [{ text: `Order ID: ${orderId}\nQuestion: ${question}` }] },
  ];

  for (let round = 0; round < 3; round += 1) {
    const resp = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': env.GEMINI_API_KEY,
      },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: SYSTEM_INSTRUCTION }] },
        contents,
        tools: [{ functionDeclarations: GEMINI_FUNCTION_DECLARATIONS }],
        toolConfig: {
          functionCallingConfig: {
            mode: round === 0 ? 'ANY' : 'AUTO',
          },
        },
        generationConfig: { temperature: 0 },
      }),
    });

    const data = (await resp.json()) as GeminiResponse;
    if (!resp.ok) {
      throw new Error(`Gemini API HTTP ${resp.status}: ${data.error?.message || 'request failed'}`);
    }

    const parts = data.candidates?.[0]?.content?.parts ?? [];
    const fnCalls = parts.filter((p) => p.functionCall?.name);

    if (fnCalls.length > 0) {
      contents.push({ role: 'model', parts });
      const responseParts: GeminiPart[] = [];
      for (const call of fnCalls) {
        const name = call.functionCall!.name;
        // Always bind tool execution to authorized orderId to prevent cross-order prompt injection.
        const result = await executeToolByName(name, orderId);
        toolTrace.push({ tool: name, result });
        responseParts.push({
          functionResponse: {
            name,
            response: { result },
          },
        });
      }
      contents.push({ role: 'user', parts: responseParts });
      continue;
    }

    const text = parts
      .map((p) => p.text ?? '')
      .join('')
      .trim();
    if (text) {
      return { answer: text, toolTrace };
    }
  }

  return null;
}

async function runOpenAiToolLoop(
  orderId: string,
  question: string,
): Promise<{ answer: string; toolTrace: ToolTraceEntry[] } | null> {
  if (!env.OPENAI_API_KEY) {
    return null;
  }

  const toolTrace: ToolTraceEntry[] = [];
  const messages: Array<Record<string, unknown>> = [
    { role: 'system', content: SYSTEM_INSTRUCTION },
    { role: 'user', content: `Order ID: ${orderId}\nQuestion: ${question}` },
  ];

  for (let round = 0; round < 3; round += 1) {
    const resp = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${env.OPENAI_API_KEY}`,
      },
      body: JSON.stringify({
        model: env.OPENAI_MODEL,
        temperature: 0,
        messages,
        tools: OPENAI_TOOL_DEFINITIONS,
        tool_choice: round === 0 ? 'required' : 'auto',
      }),
    });

    if (!resp.ok) {
      throw new Error(`OpenAI API returned HTTP ${resp.status}`);
    }

    const data = (await resp.json()) as OpenAiChatResponse;
    const message = data.choices?.[0]?.message;
    if (!message) {
      throw new Error('OpenAI API returned empty message');
    }

    if (message.tool_calls && message.tool_calls.length > 0) {
      messages.push(message as Record<string, unknown>);
      for (const tc of message.tool_calls) {
        const result = await executeToolByName(tc.function.name, orderId);
        toolTrace.push({ tool: tc.function.name, result });
        messages.push({
          role: 'tool',
          tool_call_id: tc.id,
          content: JSON.stringify(result),
        });
      }
      continue;
    }

    if (message.content) {
      return { answer: message.content.trim(), toolTrace };
    }
  }

  return null;
}

export async function askSupport(user: AuthUser, orderId: string, question: string) {
  const orderResult = await query<OrderRow>(`SELECT * FROM orders WHERE id = $1`, [orderId]);
  const order = orderResult.rows[0];
  if (!order) {
    throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
  }
  assertOrderReadAccess(user, order);

  let mode: 'gemini_tool_calls' | 'openai_tool_calls' | 'grounded_tool_engine' | 'grounded_fallback' =
    'grounded_tool_engine';
  let llmResult: { answer: string; toolTrace: ToolTraceEntry[] } | null = null;

  if (env.GEMINI_API_KEY) {
    try {
      llmResult = await runGeminiToolLoop(orderId, question);
      if (llmResult) {
        mode = 'gemini_tool_calls';
      }
    } catch (err) {
      console.error('Gemini support call failed, falling back:', err);
      mode = 'grounded_fallback';
    }
  }

  if (!llmResult && env.OPENAI_API_KEY) {
    try {
      llmResult = await runOpenAiToolLoop(orderId, question);
      if (llmResult) {
        mode = 'openai_tool_calls';
      }
    } catch (err) {
      console.error('OpenAI support call failed, falling back to grounded tool engine:', err);
      mode = 'grounded_fallback';
    }
  }

  // Always run fresh grounded tools to guarantee accurate structured fields in the response.
  const [statusData, timelineData, locData, delay] = await Promise.all([
    toolGetOrderStatus(orderId),
    toolGetOrderTimeline(orderId),
    toolGetRiderLocationAndEta(orderId),
    toolClassifyDelayReason(orderId),
  ]);

  if (!statusData || !delay) {
    throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
  }

  const toolTrace: ToolTraceEntry[] = llmResult?.toolTrace.length
    ? llmResult.toolTrace
    : [
        { tool: 'get_order_status', result: statusData },
        { tool: 'get_order_timeline', result: timelineData },
        { tool: 'get_rider_location_and_eta', result: locData },
        { tool: 'classify_delay_reason', result: delay },
      ];

  const answer =
    llmResult?.answer ?? buildGroundedAnswer(question, statusData, locData, delay);

  return {
    order_id: orderId,
    question,
    answer,
    status: statusData.status,
    payment_status: statusData.payment_status,
    eta_minutes: locData?.eta_minutes ?? null,
    delay_classification: delay,
    tool_calls: toolTrace,
    mode,
  };
}

export async function getOpsDelaySummary() {
  const result = await query<{ delay_reason: string; count: string }>(
    `SELECT COALESCE(delay_reason, 'ON_TIME') AS delay_reason, COUNT(*)::text AS count
     FROM orders
     WHERE status NOT IN ('DELIVERED', 'CANCELLED')
     GROUP BY COALESCE(delay_reason, 'ON_TIME')
     ORDER BY COUNT(*) DESC`,
  );

  return {
    active_orders_by_delay_reason: result.rows.map((r) => ({
      reason: r.delay_reason,
      count: Number(r.count),
    })),
    generated_at: new Date().toISOString(),
  };
}
