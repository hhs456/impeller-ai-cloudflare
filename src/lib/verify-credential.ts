import { api } from "./api";
import type { CredentialState, Provider, SettingsPayload } from "./types";

export async function verifyCredential(provider: Provider, key: string, native: boolean): Promise<CredentialState> {
  const path = `/api/settings/credentials/${provider}`;
  const body = JSON.stringify({ key });
  if (!native) {
    await api(path, { method: "POST", body });
    const result = await api<Pick<SettingsPayload, "credentials">>(`${path}/test`, { method: "POST", body: "{}" });
    return result.credentials[provider];
  }

  const result = await api<{ credential: CredentialState }>(`${path}/test`, { method: "POST", body });
  if (!result.credential?.valid) throw new Error("未收到有效的憑證狀態。");
  return result.credential;
}
