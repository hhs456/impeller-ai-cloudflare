import { api } from "./api";
import type { CredentialState, Provider } from "./types";

export async function verifyCredential(provider: Provider, key: string): Promise<CredentialState> {
  const path = `/api/settings/credentials/${provider}`;
  const body = JSON.stringify({ key });

  const result = await api<{ credential: CredentialState }>(`${path}/test`, { method: "POST", body });
  if (!result.credential?.valid) throw new Error("未收到有效的憑證狀態。");
  return result.credential;
}
