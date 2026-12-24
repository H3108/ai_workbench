import { authorizationUrl, identity, jsonRequest, providerJson, type OAuthProvider } from "./oauth";

export const feishu: OAuthProvider = {
  authorizationUrl(app, callback, state) {
    return authorizationUrl("https://accounts.feishu.cn/open-apis/authen/v1/authorize", {
      client_id: app.clientId, redirect_uri: callback, response_type: "code", state,
    });
  },
  codeParameter: "code",
  async identity(app, callback, code, request) {
    const token = await providerJson(request, "https://open.feishu.cn/open-apis/authen/v2/oauth/token", jsonRequest({
      grant_type: "authorization_code", client_id: app.clientId, client_secret: app.clientSecret,
      redirect_uri: callback, code,
    }));
    if (token?.code !== 0 || typeof token?.access_token !== "string" || !token.access_token) throw new Error("Feishu token exchange failed");
    const profile = await providerJson(request, "https://open.feishu.cn/open-apis/authen/v1/user_info", {
      headers: { authorization: `Bearer ${token.access_token}` },
    });
    if (profile?.code !== 0) throw new Error("Feishu profile request failed");
    return identity(profile.data?.open_id, profile.data?.name);
  },
};
