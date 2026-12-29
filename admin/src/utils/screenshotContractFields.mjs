/** True when a screenshot read carries something that Apply would write to the contract. */
export function hasContractFields(extracted) {
  return extracted.target != null || extracted.stop != null || extracted.range != null ||
    Boolean(extracted.expiryISO || extracted.expiresIn || extracted.expiresOn)
}
