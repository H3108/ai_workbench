import { authorizationUrl, identity, jsonRequest, providerJson, type OAuthProvider } from "./oauth";

export const dingtalk: OAuthProvider = {
  authorizationUrl(app, callback, state) {
    return authorizationUrl("https://login.dingtalk.com/oauth2/auth", {
      client_id: app.clientId, redirect_uri: callback, response_type: "code", scope: "openid", prompt: "consent", state,
    });
  },
  codeParameter: "authCode",
  async identity(app, _callback, code, request) {
    const token = await providerJson(request, "https://api.dingtalk.com/v1.0/oauth2/userAccessToken", jsonRequest({
      grantType: "authorization_code", clientId: app.clientId, clientSecret: app.clientSecret, code,
    }));
    if (typeof token?.accessToken !== "string" || !token.accessToken) throw new Error("DingTalk token exchange failed");
    const profile = await providerJson(request, "https://api.dingtalk.com/v1.0/contact/users/me", {
      headers: { "x-acs-dingtalk-access-token": token.accessToken },
    });
    return identity(profile?.unionId, profile?.nick);
  },
};
