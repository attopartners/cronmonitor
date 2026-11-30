export interface Env {
  DB: D1Database;
  CRONMONITOR_SECRET?: string;
  CRONMONITOR_SECRET_NEXT?: string;
  SLACK_WEBHOOK_URL?: string;
  WATCHDOG_URL?: string;
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
  ALLOWED_EMAIL_DOMAIN?: string;
  BASE_URL?: string;
}
