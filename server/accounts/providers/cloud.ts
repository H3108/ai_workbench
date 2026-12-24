import { authorizationUrl, type OAuthProvider } from "./oauth";

export const mockCloud: OAuthProvider = {
  authorizationUrl(_app, callback, state) {
    return authorizationUrl(callback, { code: "mock-cloud-owner", state });
  },
  codeParameter: "code",
  async identity(app, _callback, code) {
    if (code !== "mock-cloud-owner") throw new Error("Invalid development account");
    return { subject: app.clientId, name: "本地云账号" };
  },
};
