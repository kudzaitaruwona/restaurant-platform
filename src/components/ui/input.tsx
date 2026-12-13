import { ChevronDown } from "lucide-react";
import {
  cloneElement,
  type ComponentProps,
  isValidElement,
  type ReactElement,
  type ReactNode,
  useId,
} from "react";
import { cn } from "@/lib/utils";

/**
 * The control style (S-41): 48px tall, 10px radius, a 3:1 border on the
 * surface, a green focus ring, and text-control: 16px on small screens, so iOS
 * doesn't zoom in on focus, body size from md up. Use it on any raw <input>, <select> or
 * <textarea>, or use the components below.
 */
export const inputClassName =
  "min-h-12 w-full min-w-0 rounded-control border border-input bg-surface px-3 py-2.5 text-control text-ink placeholder:text-ink-2 outline-none transition-[border-color,box-shadow] duration-150 focus:border-ring focus:ring-2 focus:ring-ring/30 disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-danger [&[type=number]]:tabular-nums";

export function Input({ className, ...props }: ComponentProps<"input">) {
  return <input className={cn(inputClassName, className)} {...props} />;
}

export function Textarea({ className, ...props }: ComponentProps<"textarea">) {
  return <textarea className={cn(inputClassName, "min-h-24 resize-y", className)} {...props} />;
}

/** A native select with the system's chevron. `className` goes on the wrapper. */
export function Select({
  className,
  children,
  ...props
}: ComponentProps<"select"> & { children: ReactNode }) {
  return (
    <span className={cn("relative inline-flex w-full min-w-0", className)}>
      <select className={cn(inputClassName, "appearance-none pr-10")} {...props}>
        {children}
      </select>
      <ChevronDown
        aria-hidden
        className="pointer-events-none absolute top-1/2 right-3 size-5 -translate-y-1/2 text-ink-2"
      />
    </span>
  );
}

const controls: unknown[] = ["input", "select", "textarea", Input, Textarea, Select];

type Described = { "aria-describedby"?: string; children?: ReactNode };

/**
 * `node` with the first control in it described by `id`, or null if it has none
 * in sight (a component of its own that draws the control).
 */
function describe(node: ReactNode, id: string): ReactNode {
  if (Array.isArray(node)) {
    for (let at = 0; at < node.length; at++) {
      const found = describe(node[at], id);
      if (found !== null) return node.map((child, index) => (index === at ? found : child));
    }
    return null;
  }
  if (!isValidElement(node)) return null;
  const element = node as ReactElement<Described>;
  if (controls.includes(element.type)) {
    const describedBy = [element.props["aria-describedby"], id].filter(Boolean).join(" ");
    return cloneElement(element, { "aria-describedby": describedBy || undefined });
  }
  const inner = describe(element.props.children, id);
  return inner === null ? null : cloneElement(element, undefined, ...(Array.isArray(inner) ? inner : [inner]));
}

/**
 * A label above its control, with an optional hint and, when it's refused, why, below.
 * Both are outside the label, so neither is read as part of the control's name.
 * The hint is tied to the control here; a refusal is tied by the caller: a field
 * that can be refused gives an `errorId` always, and its control carries
 * aria-invalid and an aria-describedby of it while it is. A control drawn by a
 * component of its own can't be reached, so its hint stays in the label.
 */
export function Field(
  props: {
    label: ReactNode;
    hint?: ReactNode;
    className?: string;
    children: ReactNode;
  } & ({ error?: undefined; errorId?: undefined } | { error: ReactNode; errorId: string }),
) {
  const { label, hint, error, errorId, className, children } = props;
  const hintId = useId();
  // Whether a hint was passed at all, even an empty one for now: one that comes
  // and goes mustn't change what wraps the control, or it's remounted.
  const described = "hint" in props ? describe(children, hintId) : null;
  // The id goes on only while there is a hint to point at.
  const control = described === null ? children : hint ? described : describe(children, "");
  const outside = described !== null;
  const wrapped = outside || errorId !== undefined;
  const hintLine = hint && (
    <span id={outside ? hintId : undefined} className="text-caption font-normal text-ink-2">
      {hint}
    </span>
  );
  const field = (
    <label
      className={cn(
        "flex flex-col gap-1.5 text-caption font-medium text-ink-2",
        !wrapped && className,
      )}
    >
      {label}
      {control}
      {!outside && hintLine}
    </label>
  );
  if (!wrapped) return field;
  return (
    <div className={cn("flex flex-col gap-1.5", className)}>
      {field}
      {outside && hintLine}
      {error && (
        <span id={errorId} role="alert" className="text-caption font-normal text-danger">
          {error}
        </span>
      )}
    </div>
  );
}
