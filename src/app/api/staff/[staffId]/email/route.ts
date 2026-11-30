import type { NextRequest } from "next/server";
import { notFound } from "next/navigation";
import { formSaved } from "@/lib/form-response";
import { changeStaffEmail, parseEmail } from "@/lib/staff-management";
import { staffIdFrom } from "@/lib/staff-responses";
import { getTenantContext, requireOwner } from "@/lib/tenant";

/**
 * Fixes a colleague's email, from /dashboard/staff (#90), only while they have
 * never signed in. Owner only (S-26).
 */
export async function POST(
  request: NextRequest,
  context: RouteContext<"/api/staff/[staffId]/email">,
) {
  const tenant = await getTenantContext();
  requireOwner(tenant);
  const staffId = await staffIdFrom(context.params);

  const email = parseEmail(await request.formData().catch(() => new FormData()));
  if (!email.success) {
    return Response.json({ error: email.message }, { status: 400 });
  }

  const outcome = await changeStaffEmail(tenant, staffId, email.data);
  if (outcome === "not_found") notFound();
  if (outcome === "joined") {
    return Response.json(
      {
        error:
          "They've signed in with this email, so it can't be changed. To use another address, deactivate them and add it.",
      },
      { status: 409 },
    );
  }
  if (outcome === "email_taken") {
    // Emails are unique across restaurants, so this can't say more than this.
    return Response.json(
      { error: "That email can't be used: it already has a staff login." },
      { status: 409 },
    );
  }
  return formSaved(request, "/dashboard/staff");
}
