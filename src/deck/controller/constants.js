/* Names shared by the deck's React side and its controller. */
export const SCENE_IDS = ["hero", "about", "experience", "projects", "toolkit", "contact"];
/** Scene indices by name, so nothing else needs to know that "projects" is 3. */
export const SCENE = { HERO: 0, ABOUT: 1, EXPERIENCE: 2, PROJECTS: 3, TOOLKIT: 4, CONTACT: 5 };
export const LAST_SCENE = SCENE_IDS.length - 1;
/** Scene index for a path like "/about", or -1 for "/" and anything that is not a scene. */
export function sceneFromPath(pathname) {
  return SCENE_IDS.indexOf((pathname || "").replace(/^\/+|\/+$/g, ""));
}

/** Scene index for the current address, or -1 when it names no scene. */
export function sceneFromLocation(loc) {
  return sceneFromPath(loc.pathname);
}
