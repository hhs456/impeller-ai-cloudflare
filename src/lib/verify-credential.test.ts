import { expect, it, vi } from "vitest";
import { setApiTransport } from "./api";
import { verifyCredential } from "./verify-credential";

it("uses one native request and returns the masked status without reloading settings", async () => {
  const credential = { configured: true, valid: true, masked: "****1234" };
  const request = vi.fn(async () => Response.json({ credential }));
  const restore = setApiTransport({ request });
  try {
    expect(await verifyCredential("openrouter", "synthetic", true)).toEqual(credential);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith("/api/settings/credentials/openrouter/test",
      expect.objectContaining({ method: "POST", body: JSON.stringify({ key: "synthetic" }) }));
  } finally { restore(); }
});
