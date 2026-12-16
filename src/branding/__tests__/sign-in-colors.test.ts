import { contrastWithWhite } from "../app-branding.service.js";
import { signInColors } from "../sign-in-colors.js";

describe("signInColors", () => {
  it("keeps a colour that is already readable", () => {
    expect(signInColors("#0f766e").brand).toBe("#0f766e");
  });

  it.each(["#ffffff", "#fde047", "#22d3ee", "#808080"])(
    "darkens %s until it is readable",
    (hero) => {
      const { brand, brandDark } = signInColors(hero);
      expect(contrastWithWhite(brand)).toBeGreaterThanOrEqual(4.5);
      expect(contrastWithWhite(brandDark)).toBeGreaterThan(contrastWithWhite(brand));
    }
  );

  it("leaves black as it is", () => {
    expect(signInColors("#000000")).toEqual({ brand: "#000000", brandDark: "#000000" });
  });
});
