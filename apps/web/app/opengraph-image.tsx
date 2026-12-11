import { ImageResponse } from "next/og";

export const alt =
  "Trusty Squire — the zero-touch browser runtime for agents. Use and add run silently; spend, read, edit, and delete pause for Vouchflow biometrics.";
export const size = { width: 1200, height: 630 };
export const contentType = "image/png";

export default function OpenGraphImage() {
  return new ImageResponse(
    <div
      style={{
        width: "100%",
        height: "100%",
        display: "flex",
        flexDirection: "column",
        justifyContent: "space-between",
        padding: "56px 68px 48px",
        color: "#141518",
        background: "#FAFAFA",
        fontFamily: "sans-serif",
      }}
    >
      {/* Top bar: bare A1 SquireMark + lowercase wordmark lockup */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          width: "100%",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 14 }}>
          <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" width={36} height={36}>
            <path
              d="M 20.5 14 L 80.568 14 L 22.106 66.012 A 50 50 0 0 1 17 44 L 17 17.5 A 3.5 3.5 0 0 1 20.5 14 Z"
              fill="#141518"
            />
            <path
              d="M 33.228 80.871 L 83 24.928 L 83 44 A 50 50 0 0 1 50 91.021 A 50 50 0 0 1 33.228 80.871 Z"
              fill="#141518"
            />
            <path d="M 18.69 74.673 L 87.916 13.084 L 26.327 82.31 Z" fill="#141518" />
          </svg>
          <span
            style={{
              fontSize: 32,
              fontWeight: 700,
              letterSpacing: "-0.03em",
              color: "#141518",
            }}
          >
            trusty squire.
          </span>
        </div>
        <span style={{ fontSize: 20, fontWeight: 500, color: "#4B5260" }}>trustysquire.ai</span>
      </div>

      {/* Main row: VISION.md headline + Daylight Ledger custody card */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 44,
          width: "100%",
        }}
      >
        <div style={{ display: "flex", flexDirection: "column", gap: 20, width: 616 }}>
          <div
            style={{
              fontSize: 54,
              fontWeight: 700,
              lineHeight: 1.08,
              letterSpacing: "-0.035em",
              color: "#141518",
            }}
          >
            The zero-touch browser runtime for agents.
          </div>
          <div
            style={{
              fontSize: 23,
              lineHeight: 1.45,
              color: "#4B5260",
            }}
          >
            Background auth, sealed credential vaults, and biometric spend approvals via Vouchflow.
          </div>
        </div>

        <div
          style={{
            width: 404,
            display: "flex",
            flexDirection: "column",
            gap: 16,
            padding: "24px 26px",
            background: "#FFFFFF",
            border: "1px solid #E4E4DE",
            borderRadius: 12,
          }}
        >
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
              }}
            >
              <span
                style={{
                  background: "#EFF6FF",
                  color: "#1D4ED8",
                  border: "1px solid #BFDBFE",
                  borderRadius: 5,
                  padding: "3px 10px",
                  fontSize: 15,
                  fontWeight: 600,
                }}
              >
                Auth
              </span>
              <span style={{ fontSize: 15, color: "#4B5260" }}>Automatic · vaulted</span>
            </div>
            <div style={{ fontSize: 19, fontWeight: 600, color: "#141518" }}>
              Use &amp; add credentials silently
            </div>
          </div>

          <div style={{ width: "100%", height: 1, background: "#EFEFEA" }} />

          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
              }}
            >
              <span
                style={{
                  background: "#ECFDF5",
                  color: "#15803D",
                  border: "1px solid #BBF7D0",
                  borderRadius: 5,
                  padding: "3px 10px",
                  fontSize: 15,
                  fontWeight: 600,
                }}
              >
                Payment
              </span>
              <span style={{ fontSize: 15, color: "#4B5260" }}>Vouchflow · Face ID</span>
            </div>
            <div style={{ fontSize: 19, fontWeight: 600, color: "#141518" }}>
              Spend &amp; secret edits gated
            </div>
          </div>

          <div style={{ width: "100%", height: 1, background: "#EFEFEA" }} />

          <div
            style={{
              display: "flex",
              alignItems: "center",
              padding: "11px 14px",
              background: "#141518",
              color: "#FAFAFA",
              borderRadius: 8,
              fontFamily: "monospace",
              fontSize: 15,
            }}
          >
            $ npx @trusty-squire/mcp connect
          </div>
        </div>
      </div>

      {/* Footer custody rule */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          width: "100%",
          borderTop: "1px solid #E4E4DE",
          paddingTop: 18,
          fontSize: 17,
          color: "#4B5260",
        }}
      >
        <span>Use &amp; add run silently · spend, read, edit &amp; delete pause for Face ID</span>
        <span style={{ fontWeight: 600, color: "#141518" }}>MCP · SDK</span>
      </div>
    </div>,
    size,
  );
}
