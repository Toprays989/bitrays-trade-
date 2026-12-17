declare module "cloudflare:workers" {
  export function waitUntil(task:Promise<unknown>):void;
  export const env: {
    DB: import("@cloudflare/workers-types").D1Database;
  };
}
