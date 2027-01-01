import type { ChannelSender, SenderChannel, SenderMessage, SendResult } from './sender.types';

/** One sender per channel; a channel without one fails closed. This is where a fallback chain plugs in later (OC4). */
export class ChannelRouter implements ChannelSender {
  constructor(private readonly byChannel: Partial<Record<SenderChannel, ChannelSender>>) {}

  /** The sender registered for a channel, if any (tests and diagnostics). */
  senderFor(channel: SenderChannel): ChannelSender | undefined {
    return this.byChannel[channel];
  }

  supports(channel: SenderChannel): boolean {
    return this.byChannel[channel]?.supports(channel) ?? false;
  }

  adapter(channel: SenderChannel): 'smtp' | 'nest' | 'log' | null {
    const s = this.byChannel[channel];
    return s?.supports(channel) ? (s.adapter?.(channel) ?? null) : null;
  }

  async send(m: SenderMessage): Promise<SendResult> {
    const sender = this.byChannel[m.channel];
    if (!sender || !sender.supports(m.channel)) return { status: 'failed', code: 'unsupported_channel', error: `no sender for ${m.channel}`, retryable: false };
    return sender.send(m);
  }
}
