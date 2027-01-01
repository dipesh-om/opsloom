import { parse } from 'csv-parse/sync';

/** RFC 4180 rows (test side) so quoting is checked as a round trip: the exports end rows with CRLF and a lone CR or LF inside a cell is data. */
export const parseCsv = (text: string): string[][] => parse(text, { record_delimiter: '\r\n', relax_column_count: true }) as string[][];
