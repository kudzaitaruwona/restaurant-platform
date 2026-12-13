import { notFound } from "next/navigation";
import type { NextRequest } from "next/server";
import { z } from "zod";
import { addSampleData } from "@/lib/sample-data";
import { getPlatformAdminContext } from "@/lib/tenant/platform-admin";

const restaurantIdParam = z.uuid();

const refusals = {
  not_empty: {
    status: 409,
    body: { error: "This restaurant already has a menu or tables, so no sample data was added." },
  },
  phone_required: {
    status: 400,
    body: {
      error: "This restaurant has no contact phone, and online booking needs one. Enter it here.",
      field: "contactPhone",
    },
  },
};

/**
 * Adds sample data to a restaurant that has no menu and no tables (S-51).
 * Platform admin only. The id comes from the URL because the admin is choosing
 * a tenant, and reaches it only by entering it (S-28).
 */
export async function POST(
  request: NextRequest,
  context: RouteContext<"/api/admin/restaurants/[restaurantId]/sample-data">,
) {
  const admin = await getPlatformAdminContext();

  const { restaurantId } = await context.params;
  const id = restaurantIdParam.safeParse(restaurantId);
  if (!id.success) notFound();

  const phone = (await request.formData()).get("contactPhone");
  const result = await addSampleData(admin, id.data, {
    contactPhone: typeof phone === "string" ? phone : "",
  });

  if ("problem" in result) notFound();
  if (result.outcome === "phone_invalid") {
    return Response.json({ error: result.message, field: "contactPhone" }, { status: 400 });
  }
  if (result.outcome !== "added") {
    const { status, body } = refusals[result.outcome];
    return Response.json(body, { status });
  }
  return Response.json({ bookings: result.bookings }, { status: 201 });
}
