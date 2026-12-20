declare function t(key: string): string;
declare const name: string;

export const view = {
  label: "Unable to save the workspace because the disk is full. Try freeing space, then retry",
  hint: t("Hello {name}, welcome back"),
  title: `Hello ${name}, welcome back`,
};
