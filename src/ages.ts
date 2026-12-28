// The one place ages are set. The page build writes the same numbers into the Terms and Privacy pages.
// Change `terms` whenever the Terms change, so the record shows which version an owner accepted.
export const ages={owner:18,visitor:13,terms:'2026-12-28'};

// Below 13 needs verified parental consent under COPPA, which DotsOnly does not offer.
if(!Number.isInteger(ages.owner)||!Number.isInteger(ages.visitor)||ages.visitor<13||ages.owner<ages.visitor)
  throw Error('Ages must be whole numbers, 13 or more, with owners at least as old as visitors');
