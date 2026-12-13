import { isResponse, requirePermission } from "../shared";
import { krakenPoolSnapshot } from "../../../../lib/desk-market";

export async function GET(request: Request) {
  const user = await requirePermission(request, "trade:symbol_pool:view");
  if (isResponse(user)) return user;
  const headers = { "Cache-Control": "private, no-store" };
  try {
    return Response.json(await krakenPoolSnapshot(), { headers });
  } catch {
    return Response.json(
      { error: "Kraken 合约行情暂不可用" },
      { status: 503, headers },
    );
  }
}
