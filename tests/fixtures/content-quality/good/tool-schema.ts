export const tool = {
  name: "deleteWorkspace",
  description: "Deletes a workspace by its name and removes its files permanently",
  inputSchema: {
    type: "object",
    properties: {
      name: {
        type: "string",
        description: "Name of the workspace to delete permanently",
      },
    },
  },
};
