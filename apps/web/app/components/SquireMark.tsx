interface SquireMarkProps {
  size?: number;
  className?: string;
  /** Render a white outer knockout stroke so the bare A1 shield reads on dark surfaces. */
  outlined?: boolean;
}

export function SquireMark({ size = 24, className, outlined = false }: SquireMarkProps) {
  const paths = (
    <>
      <path
        d="M 20.5 14 L 80.568 14 L 22.106 66.012 A 50 50 0 0 1 17 44 L 17 17.5 A 3.5 3.5 0 0 1 20.5 14 Z"
        fill="currentColor"
      />
      <path
        d="M 33.228 80.871 L 83 24.928 L 83 44 A 50 50 0 0 1 50 91.021 A 50 50 0 0 1 33.228 80.871 Z"
        fill="currentColor"
      />
      <path d="M 18.69 74.673 L 87.916 13.084 L 26.327 82.31 Z" fill="currentColor" />
    </>
  );

  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 100 100"
      width={size}
      height={size}
      className={className}
      aria-hidden="true"
    >
      {outlined ? (
        <g
          stroke="#FFFFFF"
          strokeWidth={14}
          strokeLinejoin="round"
          paintOrder="stroke"
          style={{ color: "#111317" }}
        >
          {paths}
        </g>
      ) : (
        paths
      )}
    </svg>
  );
}
