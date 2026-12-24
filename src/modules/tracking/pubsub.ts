import Redis from 'ioredis';
import { createRedisConnection } from '../../config/redis';

type ChannelListener = (message: string) => void;

// Shared single-connection Redis Pub/Sub multiplexer so many SSE clients
// share just one Redis subscriber socket (critical for Upstash & high fan-out).
class OrderPubSubHub {
  private subscriber: Redis | null = null;
  private listeners = new Map<string, Set<ChannelListener>>();
  private connecting: Promise<void> | null = null;

  private async ensureSubscriber(): Promise<Redis> {
    if (this.subscriber && (this.subscriber.status === 'ready' || this.subscriber.status === 'connect')) {
      return this.subscriber;
    }

    if (!this.subscriber) {
      const sub = createRedisConnection(false);
      sub.on('message', (channel: string, message: string) => {
        const set = this.listeners.get(channel);
        if (!set || set.size === 0) return;
        for (const listener of set) {
          try {
            listener(message);
          } catch (err) {
            console.error(`SSE listener error on ${channel}:`, err);
          }
        }
      });
      this.subscriber = sub;
    }

    if (this.subscriber.status === 'wait') {
      if (!this.connecting) {
        this.connecting = this.subscriber.connect().finally(() => {
          this.connecting = null;
        });
      }
      await this.connecting;
    }

    return this.subscriber;
  }

  async subscribe(orderId: string, listener: ChannelListener): Promise<() => Promise<void>> {
    const channel = `order:${orderId}:events`;
    const sub = await this.ensureSubscriber();

    let set = this.listeners.get(channel);
    const isFirst = !set || set.size === 0;
    if (!set) {
      set = new Set();
      this.listeners.set(channel, set);
    }
    set.add(listener);

    if (isFirst) {
      await sub.subscribe(channel);
    }

    let unsubscribed = false;
    return async () => {
      if (unsubscribed) return;
      unsubscribed = true;

      const currentSet = this.listeners.get(channel);
      if (!currentSet) return;
      currentSet.delete(listener);

      if (currentSet.size === 0) {
        this.listeners.delete(channel);
        if (this.subscriber && this.subscriber.status === 'ready') {
          await this.subscriber.unsubscribe(channel).catch(() => undefined);
        }
      }
    };
  }

  async close(): Promise<void> {
    this.listeners.clear();
    if (this.subscriber) {
      const sub = this.subscriber;
      this.subscriber = null;
      if (sub.status !== 'end') {
        await sub.quit().catch(() => sub.disconnect());
      }
    }
  }
}

export const orderPubSubHub = new OrderPubSubHub();
