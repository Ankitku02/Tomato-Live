// Async dispatch queue entrypoint.
// Wired to BullMQ + Redis in Step 7 so order status HTTP requests never run dispatch inline.

export type DispatchJobEnqueuer = (orderId: string) => Promise<void>;

let customEnqueuer: DispatchJobEnqueuer | null = null;

export function registerDispatchEnqueuer(enqueuer: DispatchJobEnqueuer): void {
  customEnqueuer = enqueuer;
}

export async function enqueueOrderDispatch(orderId: string): Promise<void> {
  if (customEnqueuer) {
    await customEnqueuer(orderId);
    return;
  }
  console.log(`[dispatch-queue stub] Enqueue dispatch requested for order ${orderId}`);
}
