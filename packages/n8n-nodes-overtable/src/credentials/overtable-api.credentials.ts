import type { ICredentialType, INodeProperties } from "../n8n-types.js";

/**
 * The Overtable credential: the relay's address and the owner's agent key (scope relais:send).
 *
 * Saving it is this node's `connect`: n8n tests a credential with the request in `test`, and that
 * request registers the plugin for the agent (`POST /v1/people/plugin`), as `npx overtable connect`
 * does for OpenClaw and Hermes. A new agent starts observing, so nothing is blocked until the owner
 * turns enforcement on; an agent already enforcing stays enforcing (relay #629). The node itself never
 * registers: it only checks.
 */
/** Where the credential test goes: the address when it is HTTPS, else a name that never resolves. */
export const NOT_HTTPS = "https://the-overtable-address-must-start-with-https.invalid";
const TEST_BASE_URL = `={{ typeof $credentials.url === "string" && $credentials.url.startsWith("https://") ? $credentials.url : "${NOT_HTTPS}" }}`;

export class OvertableApi implements ICredentialType {
  name = "overtableApi";
  displayName = "Overtable API";
  documentationUrl = "https://overtable.dev/docs/";
  properties: INodeProperties[] = [
    {
      displayName: "Address",
      name: "url",
      type: "string",
      default: "https://app.overtable.dev",
      description: "Overtable's address. HTTPS only.",
    },
    {
      displayName: "Agent Key",
      name: "agentKey",
      type: "string",
      typeOptions: { password: true },
      default: "",
      description: "Your agent's key, with the relais:send scope",
    },
  ];
  authenticate = { type: "generic" as const, properties: { headers: { Authorization: "=Bearer {{$credentials.agentKey}}" } } };
  /**
   * n8n's credential test has no check of its own on the address, so the address is checked in the
   * expression: anything that does not start with https:// is replaced by a name under `.invalid`,
   * which never resolves (RFC 6761), and the test fails before the key is sent anywhere (attack
   * review of #642, point 3). The node refuses such an address the same way.
   */
  test = { request: { baseURL: TEST_BASE_URL, url: "/v1/people/plugin", method: "POST" as const, body: {} } };
}
