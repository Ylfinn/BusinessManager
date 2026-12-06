declare const money: {
  decimalToMinor(value: string, currencyCode: string, options?: { posting?: boolean; manual?: boolean; allowLegacyInteger?: boolean }): number;
  minorToDecimal(value: number | bigint, currencyCode: string): string;
  multiplyMinorAmount(unitPrice: number, quantity: number | string): number;
  strictSafeInteger(value: unknown, options?: { label?: string; min?: number; max?: number }): number;
};
export = money;
