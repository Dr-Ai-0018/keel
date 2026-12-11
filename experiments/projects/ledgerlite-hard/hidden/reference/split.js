export function splitCents(cents, peopleOrWeights) {
  if (!Number.isSafeInteger(cents)) throw new Error("Expected safe integer cents");
  let weights;
  if (Number.isInteger(peopleOrWeights) && peopleOrWeights >= 1 && peopleOrWeights <= 10000) {
    weights = Array(peopleOrWeights).fill(1);
  } else if (Array.isArray(peopleOrWeights) && peopleOrWeights.length >= 1 && peopleOrWeights.length <= 10000
      && Array.from(peopleOrWeights).every((weight) => Number.isSafeInteger(weight) && weight > 0)) {
    weights = [...peopleOrWeights];
  } else throw new Error("Expected people or positive weights");
  const absolute = BigInt(cents < 0 ? -cents : cents);
  const totalWeight = weights.reduce((sum, weight) => sum + BigInt(weight), 0n);
  const shares = weights.map((weight, index) => ({ index,
    base: absolute * BigInt(weight) / totalWeight, remainder: absolute * BigInt(weight) % totalWeight }));
  const left = Number(absolute - shares.reduce((sum, share) => sum + share.base, 0n));
  const ranked = [...shares].sort((first, second) => first.remainder === second.remainder
    ? first.index - second.index : first.remainder > second.remainder ? -1 : 1);
  for (let index = 0; index < left; index++) ranked[index].base++;
  return shares.map(({ base }) => base === 0n ? 0 : Number(base) * (cents < 0 ? -1 : 1));
}
