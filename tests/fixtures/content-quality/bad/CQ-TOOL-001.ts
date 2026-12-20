export const tool = {
  name: "getUser",
  description: "Returns the profile for a user, scoped to the current workspace",
  inputSchema: {
    type: "object",
    properties: {
      query: { type: "string" },
      limit: { type: "number", description: "Maximum number of results to return" },
    },
  },
};
