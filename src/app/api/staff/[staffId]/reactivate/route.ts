import type { NextRequest } from "next/server";
import { notFound } from "next/navigation";
import { formSaved } from "@/lib/form-response";
import { reactivateStaff } from "@/lib/staff-management";
import { NEEDS_OWNER_FIRST, staffIdFrom } from "@/lib/staff-responses";
import { getTenantContext, requireOwner } from "@/lib/tenant";

/** Reactivates a deactivated colleague, from /dashboard/staff (#90). Owner only (S-26). */
export async function POST(
  request: NextRequest,
  context: RouteContext<"/api/staff/[staffId]/reactivate">,
) {
  const tenant = await getTenantContext();
  requireOwner(tenant);
  const staffId = await staffIdFrom(context.params);

  const outcome = await reactivateStaff(tenant, staffId);
  if (outcome === "not_found") notFound();
  if (outcome === "needs_owner_first") {
    return Response.json({ error: NEEDS_OWNER_FIRST }, { status: 409 });
  }
  return formSaved(request, "/dashboard/staff");
}
