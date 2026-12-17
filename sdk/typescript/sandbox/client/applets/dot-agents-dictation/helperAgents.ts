/**
 * Tool-less helper agents on the Corti Agentic Framework.
 *
 * A dot-agent pipeline asks small, single-purpose agents for one answer each
 * (for example "list the plan drugs as JSON"). Each agent is found by name or
 * created on first use, its system prompt is kept current, and every message
 * is sent in isolation (no shared context between calls).
 */
import type { CortiClient } from "@corti/sdk";
import { ensureAgentWithMeta, sendAgentMessage } from "../_shared/cortiAgent";

export interface HelperAgentSpec {
  name: string;
  description: string;
  systemPrompt: string;
}

/** Sends `text` to the helper agent described by `spec` and returns its reply. */
export type AgentRunner = (spec: HelperAgentSpec, text: string) => Promise<string>;

// Agent ids per Corti identity (client id + tenant), so a token refresh
// (which creates a new CortiClient) doesn't re-list and re-patch agents.
const agentIds = new Map<string, Promise<string>>();

function ensureHelperAgent(client: CortiClient, identity: string, spec: HelperAgentSpec) {
  const key = `${identity}::${spec.name}`;
  let id = agentIds.get(key);
  if (!id) {
    id = (async () => {
      const ensured = await ensureAgentWithMeta(client, { ...spec, connectors: [] });
      if (!ensured.created) {
        // An earlier session may have created the agent with an older prompt.
        await client.agentic.agents.update(ensured.id, { systemPrompt: spec.systemPrompt });
      }
      return ensured.id;
    })();
    id.catch(() => agentIds.delete(key));
    agentIds.set(key, id);
  }
  return id;
}

/** Build an AgentRunner bound to one client. `identity` scopes the agent-id cache. */
export function createAgentRunner(client: CortiClient, identity: string): AgentRunner {
  return async (spec, text) => {
    const id = await ensureHelperAgent(client, identity, spec);
    try {
      return await sendAgentMessage(client, id, text);
    } catch (e) {
      if (!/404|not.?found/i.test(String(e))) {
        throw e;
      }
      // The cached agent was deleted elsewhere: recreate it once.
      agentIds.delete(`${identity}::${spec.name}`);
      const fresh = await ensureHelperAgent(client, identity, spec);
      return sendAgentMessage(client, fresh, text);
    }
  };
}

/** Create the given agents ahead of time so the first dot-phrase doesn't wait on it. */
export function prewarmAgents(client: CortiClient, identity: string, specs: HelperAgentSpec[]) {
  for (const spec of specs) {
    void ensureHelperAgent(client, identity, spec).catch(() => undefined);
  }
}
