import type { BookingMetrics } from "@/lib/booking-metrics";
import { cn } from "@/lib/utils";

const percent = (share: number) => `${Math.round(share * 100)}%`;

/** Before there is anything to count; never a dash (S-41 copy rules) or a false 0%. */
const NOT_YET = "Not yet";

function Metric({ label, value, detail }: { label: string; value: string; detail: string }) {
  const empty = value === NOT_YET;
  return (
    <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 px-4 py-3 sm:px-5">
      <dt className="text-body font-medium text-ink">{label}</dt>
      <dd
        className={cn(
          "col-start-2 row-span-2 row-start-1 text-lead font-semibold tabular-nums",
          empty ? "text-ink-2" : "text-ink",
        )}
      >
        {value}
      </dd>
      <dd className="text-caption text-ink-2">{detail}</dd>
    </div>
  );
}

/**
 * The success metrics (spec 04), for the owner's dashboard and the admin console
 * alike. It only shows what booking_success_metrics counted, so the two can't
 * differ. No times are shown: "while staff weren't answering" was judged on the
 * restaurant's own clock in Postgres.
 */
export function BookingMetricsPanel({ metrics }: { metrics: BookingMetrics }) {
  const { onlineShare, noShowRate } = metrics;
  return (
    <dl className="divide-y divide-line rounded-card border border-line bg-surface">
      <Metric
        label="Booked online"
        value={onlineShare === null ? NOT_YET : percent(onlineShare)}
        detail={
          onlineShare === null
            ? "No bookings yet"
            : `${metrics.online} online, ${metrics.staff} added by staff`
        }
      />
      <Metric
        label="Booked while staff weren't answering"
        value={metrics.online === 0 ? NOT_YET : String(metrics.outsideHours)}
        detail={
          metrics.online === 0
            ? "No online bookings yet"
            : "Online bookings made outside service hours"
        }
      />
      <Metric
        label="No-show rate"
        value={noShowRate === null ? NOT_YET : percent(noShowRate)}
        detail={
          noShowRate === null
            ? "No finished bookings yet"
            : `${metrics.noShows} of ${metrics.attended} finished bookings`
        }
      />
    </dl>
  );
}
