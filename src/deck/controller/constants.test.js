import { sceneFromPath, sceneFromLocation, SCENE_IDS, SCENE, LAST_SCENE } from "./constants";

describe("sceneFromPath", () => {
  test("maps every scene id to its index", () => {
    SCENE_IDS.forEach((id, i) => expect(sceneFromPath(`/${id}`)).toBe(i));
  });
  test("ignores a trailing slash", () => {
    expect(sceneFromPath("/about/")).toBe(SCENE.ABOUT);
  });
  test("returns -1 for anything that is not a scene", () => {
    expect(sceneFromPath("/")).toBe(-1);
    expect(sceneFromPath("/blogs")).toBe(-1);
    expect(sceneFromPath("")).toBe(-1);
  });
  test("sceneFromLocation reads the pathname and ignores the hash", () => {
    expect(sceneFromLocation({ pathname: "/projects", hash: "#about" })).toBe(SCENE.PROJECTS);
  });
});

describe("scene constants", () => {
  test("SCENE names line up with SCENE_IDS", () => {
    expect(SCENE_IDS[SCENE.PROJECTS]).toBe("projects");
    expect(SCENE_IDS[SCENE.CONTACT]).toBe("contact");
    expect(LAST_SCENE).toBe(SCENE_IDS.length - 1);
  });
});
