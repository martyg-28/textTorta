/** The TextTorta mark (a cake in a speech bubble) and the wordmark. The drawing is decorative; the name is text. */
export function Logo({ size = 40, className }: { size?: number; className?: string | undefined }) {
  return (
    <span className={className}>
      <svg width={size} height={size} viewBox="0 0 120 120" aria-hidden="true" focusable="false">
        <path
          d="M18 6h84a14 14 0 0 1 14 14v62a14 14 0 0 1-14 14H54l-24 20 5-20H18A14 14 0 0 1 4 82V20A14 14 0 0 1 18 6z"
          fill="#111"
        />
        <circle cx="45" cy="62" r="22" fill="#f28c38" />
        <circle cx="75" cy="62" r="22" fill="#f28c38" />
        <path
          d="M60 50q-5 15 0 33"
          fill="none"
          stroke="#111"
          strokeWidth="4"
          strokeLinecap="round"
        />
        <path
          d="M23 58c-1-17 11-25 23-21 6-8 22-8 28 0 12-4 24 4 23 21-3 7-9 6-10 0-2 9-10 9-12 0-2 8-9 7-10 1-2 6-6 6-8 0-1 6-8 7-10-1-2 9-10 9-12 0-1 6-9 7-12 0z"
          fill="#fff6dc"
        />
        <circle cx="60" cy="28" r="8" fill="#d92b1e" />
        <path
          d="M60 20q2-8 9-9"
          fill="none"
          stroke="#fff6dc"
          strokeWidth="3"
          strokeLinecap="round"
        />
      </svg>
      TextTorta
    </span>
  );
}
