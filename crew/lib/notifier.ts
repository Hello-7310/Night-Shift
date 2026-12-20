import { redactSecrets } from "./logger.js";

export interface NotifyPayload {
  title: string;
  markdown: string;
  reportPath?: string | undefined;
}

export interface NotifyResult {
  slackSent: boolean;
  discordSent: boolean;
  errors: string[];
}

export class Notifier {
  private readonly slackWebhookUrl: string;
  private readonly discordWebhookUrl: string;
  private readonly secrets: readonly string[];
  private readonly fetchImpl: typeof fetch;

  constructor(
    options: {
      slackWebhookUrl: string;
      discordWebhookUrl: string;
      secrets?: readonly string[];
    },
    fetchImpl: typeof fetch = fetch,
  ) {
    this.slackWebhookUrl = options.slackWebhookUrl.trim();
    this.discordWebhookUrl = options.discordWebhookUrl.trim();
    this.secrets = options.secrets ?? [];
    this.fetchImpl = fetchImpl;
  }

  async send(payload: NotifyPayload, dryRun: boolean = false): Promise<NotifyResult> {
    const result: NotifyResult = { slackSent: false, discordSent: false, errors: [] };
    if (dryRun) return result;

    const safeText = redactSecrets(
      `${payload.title}\n\n${payload.markdown}`.slice(0, 1900),
      this.secrets,
    );

    if (this.slackWebhookUrl) {
      try {
        const res = await this.fetchImpl(this.slackWebhookUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text: safeText }),
        });
        if (!res.ok) {
          result.errors.push(`Slack webhook returned HTTP ${res.status}`);
        } else {
          result.slackSent = true;
        }
      } catch (err) {
        result.errors.push(`Slack webhook error: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    if (this.discordWebhookUrl) {
      try {
        const res = await this.fetchImpl(this.discordWebhookUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ content: safeText }),
        });
        if (!res.ok) {
          result.errors.push(`Discord webhook returned HTTP ${res.status}`);
        } else {
          result.discordSent = true;
        }
      } catch (err) {
        result.errors.push(
          `Discord webhook error: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    return result;
  }
}
