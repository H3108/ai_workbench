export type Application = { clientId: string; clientSecret: string };
export type Identity = { subject: string; name: string };

export type OAuthProvider = {
  authorizationUrl(application: Application, callback: string, state: string): string;
  codeParameter: string;
  identity(application: Application, callback: string, code: string, request: typeof fetch): Promise<Identity>;
};

export function authorizationUrl(endpoint: string, parameters: Record<string, string>) {
  const url = new URL(endpoint);
  url.search = new URLSearchParams(parameters).toString();
  return url.href;
}

export function jsonRequest(body: object): RequestInit {
  return { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
}

export async function providerJson(request: typeof fetch, url: string, options: RequestInit = {}) {
  const response = await request(url, { ...options, redirect: "error", signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error("Provider request failed");
  return response.json();
}

export function identity(subject: unknown, name: unknown): Identity {
  if (typeof subject !== "string" || !subject || subject.length > 512) throw new Error("Provider identity is missing");
  return { subject, name: typeof name === "string" ? name.slice(0, 160) : "" };
}
