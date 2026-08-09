// @vitest-environment jsdom
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { LinearAssignee, safeLinearAvatarUrl } from "./linear-assignee.js";

afterEach(cleanup);

const assignee = {
  id: "usr_1",
  name: "Ada Lovelace",
  displayName: "Ada",
  initials: "AL",
  avatarUrl: "https://images.linear.app/ada.png",
};

describe("LinearAssignee", () => {
  it("only permits credential-free HTTPS avatar URLs", () => {
    expect(safeLinearAvatarUrl("https://cdn.example/avatar.png")).toBe(
      "https://cdn.example/avatar.png",
    );
    expect(safeLinearAvatarUrl("http://cdn.example/avatar.png")).toBeNull();
    expect(safeLinearAvatarUrl("https://user:secret@cdn.example/a")).toBeNull();
    expect(safeLinearAvatarUrl("data:image/png;base64,abc")).toBeNull();
    expect(safeLinearAvatarUrl("not a url")).toBeNull();
  });

  it("does not send a referrer and falls back to initials after image failure", () => {
    const view = render(<LinearAssignee assignee={assignee} />);
    const image = view.container.querySelector("img")!;
    expect(image.getAttribute("src")).toBe(assignee.avatarUrl);
    expect(image.getAttribute("referrerpolicy")).toBe("no-referrer");
    fireEvent.error(image);
    expect(view.container.querySelector("img")).toBeNull();
    expect(view.getByText("AL")).toBeTruthy();
    expect(view.getByText("Ada")).toBeTruthy();
  });

  it("renders a stable unassigned fallback", () => {
    expect(render(<LinearAssignee assignee={null} />).getByText("Unassigned"))
      .toBeTruthy();
  });
});
