import { smsPhone } from '@wb/types';
import { isMailbox } from '../../../common/mail/mail-config';

// CE-I1: the types, the shared message validation and the masking helper of the sender port. No imports from adapters.

export type SenderChannel = 'sms' | 'whatsapp' | 'email';

export interface SenderMessage {
  channel: SenderChannel;
  /** E.164 phone number for whatsapp, an Indian mobile as `smsPhone` gives it for sms, an address for email. */
  to: string;
  body: string;
  /** Required for email, ignored otherwise. */
  subject?: string;
  /** Delivering the same key twice sends once. Keep it opaque (never built from a phone number or code): it is logged as a short hash. */
  idempotencyKey: string;
}

export type SendFailureCode = 'invalid_message' | 'unsupported_channel' | 'not_configured' | 'provider_error';

export type SendResult =
  | { status: 'sent'; providerMessageId: string }
  | {
      status: 'failed';
      code: SendFailureCode;
      error: string;
      /** Only a retryable failure is worth another attempt (outbox retry). */ retryable: boolean;
      /** Email relays: why it failed, from a closed set (never the transport's text). */
      errorClass?: 'auth_failed' | 'unreachable' | 'rejected';
    };

export interface ChannelSender {
  /** True when this sender can deliver the channel. A fallback chain skips a sender that does not, and retries the next on a retryable failure. */
  supports(channel: SenderChannel): boolean;
  /** Never rejects for a delivery problem: it resolves a `failed` result so the caller can record status and retry. */
  send(message: SenderMessage): Promise<SendResult>;
  /** What delivers `channel` (for the status view): never a host or credential. */
  adapter?(channel: SenderChannel): 'smtp' | 'nest' | 'log' | null;
}

/** A sender that can also send as one workspace (its own relay). The delivery worker passes `msg.workspaceId`; `send` stays the deployment sender. */
export interface WorkspaceChannelSender extends ChannelSender {
  sendFor(workspaceId: string, message: SenderMessage): Promise<SendResult>;
}

export const isWorkspaceSender = (s: ChannelSender): s is WorkspaceChannelSender => typeof (s as Partial<WorkspaceChannelSender>).sendFor === 'function';

/** `***` plus the last 4 characters (nothing if the value is 4 or shorter), for logs and audit. */
export const maskRecipient = (to: string): string => (to.length > 4 ? `***${to.slice(-4)}` : '***');

const E164 = /^\+[1-9]\d{6,14}$/;
const CONTROL = /[\u0000-\u001f\u007f]/;
/** Body caps in characters: an email body, an SMS (about ten segments), a WhatsApp message. */
export const BODY_MAX: Record<SenderChannel, number> = { email: 65_536, sms: 1_600, whatsapp: 4_096 };

/** Why a message is malformed, or null. Shared by every adapter so they refuse the same input. */
export const validateMessage = (m: SenderMessage): string | null => {
  if (!m.idempotencyKey) return 'idempotencyKey is required';
  if (!m.body) return 'body is required';
  if (m.body.length > (BODY_MAX[m.channel] ?? 0)) return `body is longer than ${BODY_MAX[m.channel]} characters`;
  if (m.channel === 'email') {
    if (!isMailbox(m.to)) return 'recipient is not an email address';
    if (!m.subject) return 'subject is required for email';
    if (CONTROL.test(m.subject)) return 'subject must be one line of plain text';
  } else if (!E164.test(m.to)) return 'recipient is not an E.164 number';
  else if (m.channel === 'sms' && smsPhone(m.to) !== m.to) return 'texts go to Indian mobile numbers only (+91 and ten digits)';
  return null;
};
