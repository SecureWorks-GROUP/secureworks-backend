// Which MaxLead opportunity field each value goes into.
//
// TO FILL IN before MaxLead is switched on: Shaun has made 10 custom fields for
// Sheds (MaxLead > Settings > Custom Fields). Put each field's id on the right.
// The left side is our name for the value: "address" and "suburb" from the
// form, or the label the 3D builder sends for that choice, in lower case.
//
//   ["address", "AbC123..."],
//   ["roof style", "DeF456..."],
//
// Anything with no entry here is written in a note on the contact instead, so
// nothing the customer chose is ever lost.
export const MAXLEAD_FIELDS: ReadonlyMap<string, string> = new Map<
  string,
  string
>([]);
