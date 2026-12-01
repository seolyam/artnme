import { createAgentUIStreamResponse } from "ai";
import { getActiveUser } from "@/lib/auth";
import { aiStaffEnabled } from "@/lib/ai/flags";
import { createShopAssistant } from "@/lib/ai/assistant/agent";
import { createThrottle } from "@/lib/rate-limit";
import { cleanAssistantMessages } from "@/lib/ai/assistant/messages";
import { getCollections, getDayActivity, getOrder, getRecentOrders, getWorkQueue } from "@/app/actions/orders";
import { getDailyMoney, getRangeReport, getReceivables } from "@/app/actions/reports";
import { searchEverything } from "@/app/actions/search";
import { getProductTypeBreakdown, getTopCustomers } from "@/app/actions/analytics";

// "Ask the shop": staff-only, read-only assistant over the report actions.
// The proxy only guards /dashboard pages, so this route checks auth itself
// and answers 401 JSON rather than redirecting.

const throttle = createThrottle({ windowMs: 10 * 60 * 1000, max: 30 });

export async function POST(request: Request) {
  const user = await getActiveUser();
  if (!user) return Response.json({ error: "Sign in to use the assistant." }, { status: 401 });
  if (!aiStaffEnabled()) return Response.json({ error: "The assistant is turned off." }, { status: 403 });
  if (throttle.hit(user.id)) {
    return Response.json({ error: "Too many questions in a few minutes. Try again shortly." }, { status: 429 });
  }

  const cleaned = cleanAssistantMessages(await request.json().catch(() => null));
  if (!cleaned.ok) return Response.json({ error: cleaned.error }, { status: 400 });
  const messages = cleaned.messages;

  const agent = createShopAssistant({
    user: user.id,
    deps: {
      getReceivables,
      getRangeReport,
      getDailyMoney,
      getWorkQueue,
      getCollections,
      getDayActivity,
      getOrder,
      getRecentOrders,
      searchEverything,
      getTopCustomers,
      getProductTypeBreakdown,
    },
  });

  return createAgentUIStreamResponse({
    agent,
    uiMessages: messages,
    abortSignal: request.signal,
    timeout: 60_000,
  });
}
