import type { NextRequest } from "next/server";
import { z } from "zod";
import { getFloorLive } from "@/lib/floor";
import { getTenantContext } from "@/lib/tenant";

const headers = { "cache-control": "no-store" };

/**
 * The floor's poll (spec 06, proposed #86): every 5 seconds while the floor, or
 * one table's detail (`?table={id}`), is on screen. It answers which tables are
 * calling a waiter and a version of what the page shows; the page reloads itself
 * when the version moves and chimes for a call it hasn't seen. Owner and staff
 * (S-26). The restaurant comes from the session, never from the request.
 */
export async function GET(request: NextRequest) {
  const tenant = await getTenantContext();
  const table = request.nextUrl.searchParams.get("table");
  const id = table === null ? undefined : z.uuid().safeParse(table);
  if (id && !id.success) {
    return Response.json({ error: "That request wasn't valid." }, { status: 400, headers });
  }
  return Response.json(await getFloorLive(tenant, id?.data), { headers });
}
