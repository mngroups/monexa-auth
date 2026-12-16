/** Scopes of service (client_credentials) tokens, checked by `requireService`. */
export const SERVICE_SCOPES = {
  membersProvision: "members:provision",
  membersLimit: "members:limit",
  membersManage: "members:manage",
} as const;

/** Space-separated list, as a resource server declares its scopes. */
export const SERVICE_SCOPE_LIST = Object.values(SERVICE_SCOPES).join(" ");
