import { NextRequest, NextResponse } from "next/server";
import Redis from "ioredis";

const GRAPH_API_VERSION = "v27.0";
const GRAPH_API_BASE = `https://graph.facebook.com/${GRAPH_API_VERSION}`;
const STATE_COOKIE = "ig_oauth_state";

interface DiscoveredAccount {
  id: string;
  username: string;
  profilePictureUrl?: string;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function clearStateCookie(res: NextResponse) {
  res.cookies.set(STATE_COOKIE, "", {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/api/auth/instagram/callback",
    maxAge: 0,
  });
  return res;
}

async function discoverAccounts(accessToken: string): Promise<DiscoveredAccount[]> {
  const headers = { Authorization: `Bearer ${accessToken}` };
  const seen = new Set<string>();
  const accounts: DiscoveredAccount[] = [];
  const push = (acc: any) => {
    if (!acc?.id || seen.has(String(acc.id))) return;
    seen.add(String(acc.id));
    accounts.push({
      id: String(acc.id),
      username: acc.username ? String(acc.username) : String(acc.id),
      profilePictureUrl: acc.profile_picture_url ? String(acc.profile_picture_url) : undefined,
    });
  };

  try {
    const res = await fetch(
      `${GRAPH_API_BASE}/me/assigned_instagram_accounts?fields=id,username,profile_picture_url`,
      { headers }
    );
    const data = await res.json().catch(() => ({}));
    if (res.ok && Array.isArray(data?.data)) {
      for (const item of data.data) push(item);
    }
  } catch {
    // Fallback below covers Facebook-Page-linked portfolios.
  }

  if (accounts.length === 0) {
    const res = await fetch(
      `${GRAPH_API_BASE}/me/accounts?fields=instagram_business_account{id,username,profile_picture_url}`,
      { headers }
    );
    const data = await res.json().catch(() => ({}));
    if (res.ok && Array.isArray(data?.data)) {
      for (const page of data.data) {
        if (page?.instagram_business_account) push(page.instagram_business_account);
      }
    }
  }

  return accounts;
}

function errorHtml(title: string, message: string, status: number): NextResponse {
  const res = new NextResponse(
    `<!DOCTYPE html><html><head><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>OAuth Error</title></head>
    <body style="font-family:-apple-system,sans-serif;background:#09090b;color:#fff;padding:24px;text-align:center;">
      <h2 style="color:#ef4444;">${escapeHtml(title)}</h2>
      <p style="color:#a1a1aa;margin-top:8px;">${escapeHtml(message)}</p>
    </body></html>`,
    { headers: { "Content-Type": "text/html; charset=utf-8" }, status }
  );
  return clearStateCookie(res);
}

export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const code = searchParams.get("code");
  const error = searchParams.get("error_description") || searchParams.get("error");
  const state = searchParams.get("state");
  const expectedState = req.cookies.get(STATE_COOKIE)?.value;

  if (error) {
    return errorHtml("Authorization Canceled or Failed", error, 400);
  }
  if (!code) {
    return clearStateCookie(NextResponse.json({ error: "Missing authorization code" }, { status: 400 }));
  }
  if (!expectedState || !state || expectedState !== state) {
    return errorHtml("Invalid OAuth State", "Please restart the connection at /api/auth/instagram/start.", 400);
  }

  const clientId = process.env.META_APP_ID;
  const clientSecret = process.env.META_APP_SECRET;
  const redirectUri = process.env.IG_REDIRECT_URI;
  if (!clientId || !clientSecret || !redirectUri) {
    return errorHtml("Server Misconfigured", "Missing META_APP_ID, META_APP_SECRET, or IG_REDIRECT_URI.", 500);
  }

  try {
    const tokenUrl = new URL(`${GRAPH_API_BASE}/oauth/access_token`);
    tokenUrl.searchParams.set("client_id", clientId);
    tokenUrl.searchParams.set("client_secret", clientSecret);
    tokenUrl.searchParams.set("redirect_uri", redirectUri);
    tokenUrl.searchParams.set("code", code);

    const tokenRes = await fetch(tokenUrl.toString());
    const tokenData = await tokenRes.json().catch(() => ({}));
    if (!tokenRes.ok || !tokenData?.access_token) {
      const msg = tokenData?.error?.message || `Token exchange failed (HTTP ${tokenRes.status})`;
      return errorHtml("Token Exchange Failed", msg, 502);
    }

    const accessToken = String(tokenData.access_token);
    const accounts = await discoverAccounts(accessToken);
    const primary = accounts[0];

    if (process.env.REDIS_URL) {
      try {
        const redis = new Redis(process.env.REDIS_URL);
        await redis.set("instagram:access_token", accessToken);
        if (primary?.id) {
          await redis.set("instagram:user_id", primary.id);
        }
        await redis.set(
          "instagram:account_info",
          JSON.stringify({
            accounts,
            primaryId: primary?.id || null,
            primaryUsername: primary?.username || null,
            updatedAt: new Date().toISOString(),
            hasAccessToken: true,
          })
        );
        await redis.quit();
      } catch (redisErr) {
        console.warn("Failed to cache Instagram credentials in Redis:", redisErr);
      }
    }

    if (req.headers.get("accept")?.includes("application/json")) {
      return clearStateCookie(
        NextResponse.json({
          success: true,
          accounts,
          igUserId: primary?.id || null,
          accessToken,
        })
      );
    }

    const safeToken = escapeHtml(accessToken);
    const safeUserId = escapeHtml(primary?.id || "");
    const safeUsername = escapeHtml(primary?.username || "Instagram Account");
    const safeAvatar = primary?.profilePictureUrl ? escapeHtml(primary.profilePictureUrl) : "";
    const extraAccountsHtml =
      accounts.length > 1
        ? `<div class="token-box"><div class="token-label">All Shared Accounts</div><div class="token-value">${accounts
            .map((a) => `${escapeHtml(a.username)}: ${escapeHtml(a.id)}`)
            .join("<br/>")}</div></div>`
        : "";

    const html = `<!DOCTYPE html>
    <html lang="en">
    <head>
      <meta charset="UTF-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
      <title>Instagram Connected</title>
      <style>
        * { box-sizing: border-box; margin: 0; padding: 0; }
        body {
          background-color: #09090b; color: #f4f4f5;
          font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
          display: flex; align-items: center; justify-content: center;
          min-height: 100vh; padding: 20px;
        }
        .card {
          background: #18181b; border: 1px solid #27272a; border-radius: 16px;
          padding: 28px; max-width: 480px; width: 100%; text-align: center;
          box-shadow: 0 10px 30px rgba(0,0,0,0.5);
        }
        .badge {
          display: inline-flex; align-items: center; gap: 6px;
          background: #052e16; color: #4ade80; font-size: 13px; font-weight: 600;
          padding: 6px 14px; border-radius: 9999px; margin-bottom: 20px;
          border: 1px solid #166534;
        }
        .avatar {
          width: 72px; height: 72px; border-radius: 50%; margin: 0 auto 12px;
          border: 2px solid #e1306c; object-fit: cover;
        }
        h1 { font-size: 20px; font-weight: 700; margin-bottom: 4px; }
        .handle { color: #a1a1aa; font-size: 14px; margin-bottom: 20px; }
        .token-box {
          background: #09090b; border: 1px solid #27272a; border-radius: 10px;
          padding: 12px; margin-bottom: 12px; text-align: left;
        }
        .token-label {
          font-size: 11px; font-weight: 600; text-transform: uppercase;
          color: #71717a; margin-bottom: 6px;
        }
        .token-value {
          font-family: monospace; font-size: 12px; word-break: break-all;
          color: #38bdf8; max-height: 90px; overflow-y: auto; user-select: all;
        }
        button {
          width: 100%; background: #e1306c; color: #fff; border: none;
          padding: 12px; border-radius: 10px; font-size: 14px; font-weight: 600;
          cursor: pointer; margin-bottom: 10px;
        }
        button:hover { background: #be123c; }
        .instructions { font-size: 12px; color: #71717a; line-height: 1.5; margin-top: 8px; }
        .warn {
          background: #422006; border: 1px solid #854d0e; color: #fde68a;
          border-radius: 10px; padding: 12px; font-size: 12px; margin-bottom: 12px;
        }
      </style>
    </head>
    <body>
      <div class="card">
        <div class="badge">● Instagram Connected</div>
        ${safeAvatar ? `<img src="${safeAvatar}" alt="Avatar" class="avatar" />` : ""}
        <h1>@${safeUsername}</h1>
        <div class="handle">Unified Login SUAT (does not expire)</div>

        ${
          primary
            ? `<div class="token-box">
                <div class="token-label">IG_USER_ID</div>
                <div id="userId" class="token-value">${safeUserId}</div>
              </div>
              <button onclick="copyEl('userId', this, 'Copy IG_USER_ID')">Copy IG_USER_ID</button>`
            : `<div class="warn">Token received, but Meta returned no assigned Instagram accounts. Confirm whythisintech was selected during login.</div>`
        }

        ${extraAccountsHtml}

        <div class="token-box">
          <div class="token-label">IG_ACCESS_TOKEN</div>
          <div id="token" class="token-value">${safeToken}</div>
        </div>
        <button onclick="copyEl('token', this, 'Copy IG_ACCESS_TOKEN')">Copy IG_ACCESS_TOKEN</button>

        <div class="instructions">
          Save <strong>IG_USER_ID</strong> and <strong>IG_ACCESS_TOKEN</strong> in your GitHub repository secrets. You can now close this tab.
        </div>
      </div>
      <script>
        function copyEl(id, btn, label) {
          const val = document.getElementById(id).innerText;
          navigator.clipboard.writeText(val).then(() => {
            btn.innerText = 'Copied!';
            btn.style.background = '#16a34a';
            setTimeout(() => { btn.innerText = label; btn.style.background = '#e1306c'; }, 2500);
          });
        }
      </script>
    </body>
    </html>`;

    return clearStateCookie(
      new NextResponse(html, {
        headers: { "Content-Type": "text/html; charset=utf-8" },
        status: 200,
      })
    );
  } catch (err: any) {
    console.error("Instagram OAuth callback error:", err?.message || err);
    return errorHtml("OAuth Failed", err?.message || "Unknown error", 500);
  }
}
