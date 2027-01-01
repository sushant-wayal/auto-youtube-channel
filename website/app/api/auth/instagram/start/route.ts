import crypto from "crypto";
import { NextResponse } from "next/server";

const GRAPH_API_VERSION = "v27.0";
const STATE_COOKIE = "ig_oauth_state";

export async function GET() {
  const clientId = process.env.META_APP_ID;
  const configId = process.env.IG_CONFIG_ID;
  const redirectUri = process.env.IG_REDIRECT_URI;

  if (!clientId || !configId || !redirectUri) {
    return NextResponse.json(
      {
        error: "Missing required env vars: META_APP_ID, IG_CONFIG_ID, IG_REDIRECT_URI",
      },
      { status: 500 }
    );
  }

  const state = crypto.randomBytes(16).toString("hex");
  const authUrl = new URL(`https://www.facebook.com/${GRAPH_API_VERSION}/dialog/oauth`);
  authUrl.searchParams.set("client_id", clientId);
  authUrl.searchParams.set("config_id", configId);
  authUrl.searchParams.set("redirect_uri", redirectUri);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("state", state);
  authUrl.searchParams.set("prompt", "login");

  const res = NextResponse.redirect(authUrl.toString());
  res.cookies.set(STATE_COOKIE, state, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/api/auth/instagram/callback",
    maxAge: 600,
  });
  return res;
}
