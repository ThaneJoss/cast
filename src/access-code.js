export const ACCESS_CODE_PATTERN = "[0-9]{1,16}";
const accessCode = new RegExp(`^${ACCESS_CODE_PATTERN}$`);

export function isAccessCode(value) {
  return typeof value === "string" && accessCode.test(value);
}
