// Offline stand-in for jimp: image cropping is not exercised in these tests.
export const Jimp = { read: async () => { throw new Error("image processing not available in offline tests"); } };
