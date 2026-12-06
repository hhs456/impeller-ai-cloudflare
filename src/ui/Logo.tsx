export function LogoMark({ size = 30 }: { size?: number }) {
  return (
    <svg className="logo-mark" width={size} height={size} viewBox="0 0 32 32" fill="none" aria-hidden="true" focusable="false">
      <rect x="0.75" y="0.75" width="30.5" height="30.5" rx="9.25" className="logo-plate" strokeWidth="1.5" />
      <circle cx="16" cy="16" r="10.6" className="logo-ring" strokeWidth="1.5" strokeDasharray="50 17" transform="rotate(-38 16 16)" />
      <g className="logo-blades" strokeWidth="1.9" strokeLinecap="round">
        <path d="M16 16C16 11.6 17.9 8.6 21.7 7.4" />
        <path d="M16 16C20.4 16 23.4 17.9 24.6 21.7" />
        <path d="M16 16C16 20.4 14.1 23.4 10.3 24.6" />
        <path d="M16 16C11.6 16 8.6 14.1 7.4 10.3" />
      </g>
      <circle cx="16" cy="16" r="2.5" className="logo-hub" />
    </svg>
  );
}
