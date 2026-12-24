import type { AgentData } from '../types';
const hasDecision = (available: unknown, name: string) =>
  !Array.isArray(available) ||
  available.some((decision) => {
    if (typeof decision === 'string') return decision === name;
    return decision && typeof decision === 'object' && name in decision;
  });

export function buildApprovalModel(request: AgentData) {
  const method = request.method;
  const params = request.params || {};
  const available = params.availableDecisions;
  const base = {
    reason: params.reason || null,
    cwd: params.cwd || null,
    command: params.command || null,
    primary: { label: 'Allow once', decision: 'accept' },
    deny: { label: 'Deny', decision: 'decline' },
    cancel: null,
    leading: null,
    scoped: null,
  };

  if (method === 'item/commandExecution/requestApproval') {
    let scoped: { label: string; decision: string | AgentData } | null = hasDecision(available, 'acceptForSession')
      ? { label: 'Allow this conversation', decision: 'acceptForSession' }
      : null;
    if (
      params.proposedExecpolicyAmendment?.length &&
      params.proposedExecpolicyAmendment.every((line: string) => !/[\r\n]/.test(line))
    ) {
      scoped = {
        label: 'Allow similar commands',
        decision: { acceptWithExecpolicyAmendment: { execpolicy_amendment: params.proposedExecpolicyAmendment } },
      };
    }
    const network = params.networkApprovalContext;
    if (params.proposedNetworkPolicyAmendments?.length && hasDecision(available, 'applyNetworkPolicyAmendment')) {
      const amendment =
        params.proposedNetworkPolicyAmendments.find((entry: AgentData) => entry.action === 'allow') ||
        params.proposedNetworkPolicyAmendments[0];
      const leading = {
        label: amendment?.host ? `Always allow ${amendment.host}` : 'Always allow',
        decision: { applyNetworkPolicyAmendment: { network_policy_amendment: amendment } },
      };
      return {
        ...base,
        kind: 'network',
        identity: 'Internet access',
        title: `Allow ChatGPT to connect to ${network?.host || amendment?.host || 'the internet'}?`,
        subtitle: `${network?.host || amendment?.host} isn't on the current network allowlist`,
        scoped: hasDecision(available, 'acceptForSession')
          ? { label: 'Allow this conversation', decision: 'acceptForSession' }
          : null,
        leading,
      };
    }
    return {
      ...base,
      kind: network ? 'network' : 'exec',
      identity: network ? 'Internet access' : 'Terminal',
      title: network
        ? `Allow ChatGPT to connect to ${network.host || 'the internet'}?`
        : 'Allow ChatGPT to run this command?',
      subtitle: network?.host ? `${network.host} isn't on the current network allowlist` : params.cwd || null,
      scoped,
    };
  }

  if (method === 'item/fileChange/requestApproval') {
    return {
      ...base,
      kind: 'patch',
      identity: 'Edit files',
      title: `Allow ChatGPT to edit the following ${params.fileCount === 1 ? 'file' : 'files'}?`,
      subtitle: params.grantRoot || null,
      scoped: hasDecision(available, 'acceptForSession')
        ? { label: 'Allow all edits', decision: 'acceptForSession' }
        : null,
    };
  }

  if (method === 'item/permissions/requestApproval') {
    const permissions = params.permissions || {};
    const rows = permissionRows(permissions);
    const network = permissions.network?.enabled;
    const reads = rows.filter((row) => row.label === 'Read').map((row) => row.value);
    const writes = rows.filter((row) => row.label === 'Write').map((row) => row.value);
    const paths = [...new Set([...reads, ...writes])].join(', ');
    let action = network ? 'connect to the internet' : '';
    const fileAction =
      reads.length && writes.length
        ? `view and edit the contents of ${paths}`
        : writes.length
          ? `edit the contents of ${paths}`
          : reads.length
            ? `view the contents of ${paths}`
            : '';
    if (action && fileAction) action += ` and ${fileAction}`;
    else action ||= fileAction || 'use additional permissions';
    const decision = (scope: string) => ({ permissions, scope, strictAutoReview: false });
    return {
      ...base,
      kind: 'permission',
      identity: network && !fileAction ? 'Internet access' : 'Permissions',
      title: `Allow ChatGPT to ${action}?`,
      subtitle: params.reason || null,
      reason: null,
      primary: { label: 'Allow once', decision: decision('turn') },
      scoped: { label: 'Allow this conversation', decision: decision('session') },
      deny: { label: 'Deny', decision: { permissions: {}, scope: 'turn' } },
      cancel: null,
      permissions,
    };
  }

  throw new Error(`Unsupported approval request: ${method}`);
}

export function permissionRows(permissions: AgentData = {}) {
  const rows = [];
  if (permissions.network?.enabled) rows.push({ label: 'Network', value: 'Allow network access' });
  const fs = permissions.fileSystem || {};
  for (const path of fs.read || []) rows.push({ label: 'Read', value: path });
  for (const path of fs.write || []) rows.push({ label: 'Write', value: path });
  for (const entry of fs.entries || []) {
    const path = entry.path?.path || entry.path?.pattern || entry.path?.value?.kind || 'File system';
    rows.push({ label: entry.access?.[0]?.toUpperCase() + entry.access?.slice(1) || 'Access', value: path });
  }
  return rows;
}
