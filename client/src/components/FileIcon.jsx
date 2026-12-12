import { fileKind } from '../utils/format.js';

const LABEL = { image: 'IMG', video: 'VID', audio: 'AUD', archive: 'ZIP', document: 'DOC', file: 'FILE' };
export default function FileIcon({ name, type }) {
  const k = fileKind(name, type);
  return (
    <span className={`ficon ficon-${k}`} aria-hidden="true">
      {LABEL[k]}
    </span>
  );
}
