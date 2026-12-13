import { env } from "cloudflare:workers";
import type { exchangeCredentials } from "../db/schema";
import { decryptCredential } from "./credential-vault";
import { accountKeyContext } from "./account-exchange";
import { readFlexWallet, readFuturesSnapshot, flexBalance } from "./kraken-futures";

const bindings = env as unknown as {
  NQ_KRAKEN_FUTURES_OWNER?: string;
  NQ_KRAKEN_FLEX_ENVELOPE?: string;
  KRAKEN_READ?: { fetch: typeof fetch };
};

export async function hostedKeys(owner: string) {
  const envelope = bindings.NQ_KRAKEN_FLEX_ENVELOPE;
  if (!envelope || owner !== bindings.NQ_KRAKEN_FUTURES_OWNER?.trim().toLowerCase())
    throw new Error("未配置托管凭据");
  const { ciphertext, iv } = JSON.parse(envelope);
  const data = JSON.parse(await decryptCredential(ciphertext, iv, `nexusquant:${owner}:kraken-flex:v1`));
  return { apiKey: data.apiKey as string, secretKey: data.secret as string };
}

export async function krakenAccountKeys(row: typeof exchangeCredentials.$inferSelect) {
  if (row.exchange !== "KRAKEN_FUTURES") throw new Error("账户交易所不匹配");
  const context = (field: "api-key" | "secret-key") =>
    accountKeyContext(row.ownerEmail, row.accountId, field, row.exchange);
  const apiKey = await decryptCredential(row.apiKeyCiphertext, row.apiKeyIv, context("api-key"));
  const secret = await decryptCredential(row.secretKeyCiphertext, row.secretKeyIv, context("secret-key"));
  return { apiKey, secret, reader: bindings.KRAKEN_READ?.fetch.bind(bindings.KRAKEN_READ) };
}

export async function krakenBalance(row: typeof exchangeCredentials.$inferSelect, verify = false) {
  const keys = await krakenAccountKeys(row);
  const [wallet] = await Promise.all([
    readFlexWallet(keys),
    verify ? readFuturesSnapshot(keys) : undefined,
  ]);
  return flexBalance(wallet);
}
