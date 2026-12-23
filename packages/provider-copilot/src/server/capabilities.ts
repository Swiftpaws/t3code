import { type OrchestrationV2ProviderCapabilities, ProviderDriverKind } from "@t3tools/contracts";
import { AcpProviderCapabilities } from "@t3tools/provider-acp/server/capabilities";

export const GITHUB_COPILOT_PROVIDER = ProviderDriverKind.make("githubCopilot");

export const GitHubCopilotProviderCapabilities = {
  ...AcpProviderCapabilities,
  sessions: { ...AcpProviderCapabilities.sessions, supportsModelSwitchInSession: true },
  // Read while no session is open, where nothing has been negotiated yet.
  threads: {
    ...AcpProviderCapabilities.threads,
    canReadThreadSnapshot: true,
    canForkThread: true,
    canForkFromTurn: true,
  },
  planning: { ...AcpProviderCapabilities.planning, emitsProposedPlan: true },
  subagents: {
    ...AcpProviderCapabilities.subagents,
    supportsSubagents: true,
    emitsSubagentLifecycle: true,
  },
  tools: { ...AcpProviderCapabilities.tools, supportsMcpTools: true },
  turns: {
    ...AcpProviderCapabilities.turns,
    supportsActiveSteering: true,
    activeSteeringAcceptsAttachments: true,
    // A steer joins the turn and stops nothing, so automatic messages may steer too.
    activeSteeringInterruptsTools: false,
    supportsSteeringByInterruptRestart: false,
  },
} satisfies OrchestrationV2ProviderCapabilities;
