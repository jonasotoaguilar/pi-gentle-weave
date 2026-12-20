export const tool = {
  name: "getResult",
  description: 'Returns the user_id together with its status: "ACTIVE"',
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string", description: "Identifier of the result to return" },
    },
  },
};
