export const openApiSpec = {
  openapi: '3.0.3',
  info: {
    title: 'Tomato Live API',
    version: '1.0.0',
    description:
      'Backend for food order dispatch, rider location ingestion, SSE live tracking with ETA, signed payment webhooks, and tool-backed order support.',
  },
  servers: [{ url: '/', description: 'Current server' }],
  components: {
    securitySchemes: {
      bearerAuth: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
      },
    },
    schemas: {
      ErrorResponse: {
        type: 'object',
        properties: {
          error: {
            type: 'object',
            properties: {
              code: { type: 'string', example: 'VALIDATION_ERROR' },
              message: { type: 'string', example: 'Invalid request data' },
              details: { nullable: true },
            },
            required: ['code', 'message'],
          },
        },
      },
      LatLng: {
        type: 'object',
        properties: {
          lat: { type: 'number', example: 12.9716 },
          lng: { type: 'number', example: 77.5946 },
        },
        required: ['lat', 'lng'],
      },
      Order: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          customer_id: { type: 'string', format: 'uuid' },
          restaurant_id: { type: 'string', format: 'uuid' },
          rider_id: { type: 'string', format: 'uuid', nullable: true },
          status: {
            type: 'string',
            enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
          },
          payment_status: {
            type: 'string',
            enum: ['PENDING', 'SUCCEEDED', 'FAILED', 'REFUNDED'],
          },
          total: { type: 'number', example: 499 },
          items: { type: 'array', items: { type: 'object' } },
          pickup: { $ref: '#/components/schemas/LatLng' },
          drop: { $ref: '#/components/schemas/LatLng' },
          delay_reason: { type: 'string', nullable: true },
          version: { type: 'integer' },
          created_at: { type: 'string', format: 'date-time' },
          updated_at: { type: 'string', format: 'date-time' },
        },
        required: ['id', 'status', 'total'],
      },
    },
  },
  paths: {
    '/health': {
      get: {
        tags: ['System'],
        summary: 'Service health check (PostgreSQL + Redis)',
        responses: {
          '200': { description: 'All dependencies healthy' },
          '503': { description: 'One or more dependencies unavailable' },
        },
      },
    },
    '/api/auth/register': {
      post: {
        tags: ['Auth'],
        summary: 'Register customer, restaurant, or rider',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['email', 'password', 'name', 'role'],
                properties: {
                  email: { type: 'string', format: 'email' },
                  password: { type: 'string', minLength: 8 },
                  name: { type: 'string' },
                  role: { type: 'string', enum: ['customer', 'restaurant', 'rider'] },
                  restaurant: {
                    type: 'object',
                    properties: {
                      name: { type: 'string' },
                      lat: { type: 'number' },
                      lng: { type: 'number' },
                    },
                  },
                  rider: {
                    type: 'object',
                    properties: { capacity: { type: 'integer', minimum: 1, maximum: 10 } },
                  },
                },
              },
            },
          },
        },
        responses: {
          '201': { description: 'Account created with JWT token' },
          '409': { description: 'Email already exists' },
        },
      },
    },
    '/api/auth/login': {
      post: {
        tags: ['Auth'],
        summary: 'Login and obtain JWT token',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['email', 'password'],
                properties: {
                  email: { type: 'string', format: 'email' },
                  password: { type: 'string' },
                },
              },
            },
          },
        },
        responses: {
          '200': { description: 'Authenticated with JWT token' },
          '401': { description: 'Invalid credentials' },
        },
      },
    },
    '/api/auth/me': {
      get: {
        tags: ['Auth'],
        summary: 'Current user profile',
        security: [{ bearerAuth: [] }],
        responses: {
          '200': { description: 'Authenticated profile' },
          '401': { description: 'Unauthorized' },
        },
      },
    },
    '/api/eval/actors': {
      post: {
        tags: ['Eval Hooks'],
        summary: 'Bulk-create riders, restaurants, and customers (requires ENABLE_EVAL_HOOKS=true)',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['near'],
                properties: {
                  riders: { type: 'integer', example: 10 },
                  restaurants: { type: 'integer', example: 2 },
                  customers: { type: 'integer', example: 5 },
                  near: { $ref: '#/components/schemas/LatLng' },
                  rider_capacity: { type: 'integer', default: 2 },
                },
              },
            },
          },
        },
        responses: {
          '201': {
            description: 'Created actors and JWTs',
          },
          '404': { description: 'Eval hooks disabled' },
        },
      },
    },
    '/api/orders': {
      post: {
        tags: ['Orders'],
        summary: 'Create an order (idempotent via Idempotency-Key header)',
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            name: 'Idempotency-Key',
            in: 'header',
            required: true,
            schema: { type: 'string' },
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['restaurant_id'],
                properties: {
                  restaurant_id: { type: 'string', format: 'uuid' },
                  items: { type: 'array', items: { type: 'object' } },
                  total: { type: 'number', example: 250 },
                  drop: { $ref: '#/components/schemas/LatLng' },
                },
              },
            },
          },
        },
        responses: {
          '201': {
            description: 'Order created or replayed idempotently',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Order' } } },
          },
          '400': { description: 'Validation error or missing Idempotency-Key' },
          '409': { description: 'Idempotency-Key reused with different payload' },
        },
      },
    },
    '/api/orders/{id}': {
      get: {
        tags: ['Orders'],
        summary: 'Get order details',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
        responses: {
          '200': {
            description: 'Order details',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Order' } } },
          },
          '403': { description: 'Forbidden' },
          '404': { description: 'Order not found' },
        },
      },
    },
    '/api/orders/{id}/status': {
      post: {
        tags: ['Orders'],
        summary: 'Transition order status (strict state machine; enqueues BullMQ dispatch on READY)',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['status'],
                properties: {
                  status: {
                    type: 'string',
                    enum: ['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
                  },
                  reason: { type: 'string' },
                },
              },
            },
          },
        },
        responses: {
          '200': { description: 'Order transitioned' },
          '403': { description: 'Role not allowed for transition' },
          '409': { description: 'Illegal transition or payment required' },
        },
      },
    },
    '/api/orders/{id}/track': {
      get: {
        tags: ['Tracking'],
        summary: 'Live order tracking stream (Server-Sent Events)',
        description:
          'Streams `snapshot`, `status`, `assigned`, `payment`, and `location` SSE events with door-to-door ETA updates. Accepts `Authorization: Bearer <jwt>` or optional `?token=<jwt>` for browser EventSource.',
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          { name: 'token', in: 'query', required: false, schema: { type: 'string' } },
        ],
        responses: {
          '200': { description: 'text/event-stream SSE connection' },
          '401': { description: 'Unauthorized' },
          '403': { description: 'Forbidden' },
        },
      },
    },
    '/api/riders/{id}/location': {
      post: {
        tags: ['Riders'],
        summary: 'Ingest rider GPS ping (Redis GEO + 60s offline TTL heartbeat)',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/LatLng' },
            },
          },
        },
        responses: {
          '200': { description: 'Location ingested and broadcast to active orders' },
        },
      },
    },
    '/api/riders/{id}/offers': {
      get: {
        tags: ['Riders'],
        summary: 'List active non-expired dispatch offers for rider',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
        responses: {
          '200': {
            description: 'Active offers',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    offers: {
                      type: 'array',
                      items: {
                        type: 'object',
                        properties: {
                          offer_id: { type: 'string', format: 'uuid' },
                          order_id: { type: 'string', format: 'uuid' },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
    '/api/riders/{id}/offers/{offerId}/accept': {
      post: {
        tags: ['Riders'],
        summary: 'Atomically accept a dispatch offer (row-locked, capacity-checked, expiry-checked)',
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          { name: 'offerId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
        ],
        responses: {
          '200': { description: 'Offer accepted and order assigned' },
          '409': { description: 'Offer expired, already assigned, or rider at full capacity' },
        },
      },
    },
    '/api/payments/webhook': {
      post: {
        tags: ['Payments'],
        summary: 'Signed payment webhook receiver (HMAC-SHA256 + replay window + idempotent)',
        parameters: [
          {
            name: 'X-Signature',
            in: 'header',
            required: true,
            schema: { type: 'string', example: 't=1735000000,v1=<hex-hmac-sha256>' },
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['id', 'type', 'data'],
                properties: {
                  id: { type: 'string' },
                  type: { type: 'string', enum: ['payment.succeeded', 'payment.failed'] },
                  data: {
                    type: 'object',
                    required: ['order_id', 'amount'],
                    properties: {
                      order_id: { type: 'string', format: 'uuid' },
                      amount: { type: 'number' },
                    },
                  },
                },
              },
            },
          },
        },
        responses: {
          '200': { description: 'Processed or idempotently ignored duplicate' },
          '401': { description: 'Invalid signature or expired timestamp' },
        },
      },
    },
    '/api/support/ask': {
      post: {
        tags: ['AI Support'],
        summary: 'Answer order questions strictly from live DB/Redis tool calls + classify delay',
        security: [{ bearerAuth: [] }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['order_id', 'question'],
                properties: {
                  order_id: { type: 'string', format: 'uuid' },
                  question: { type: 'string', example: 'Where is my order and why is it late?' },
                },
              },
            },
          },
        },
        responses: {
          '200': { description: 'Grounded answer with tool call trace and delay classification' },
        },
      },
    },
    '/api/support/ops/delays': {
      get: {
        tags: ['AI Support'],
        summary: 'Ops delay breakdown across active orders (admin only)',
        security: [{ bearerAuth: [] }],
        responses: {
          '200': { description: 'Aggregated counts by delay reason' },
          '403': { description: 'Admin role required' },
        },
      },
    },
  },
};
