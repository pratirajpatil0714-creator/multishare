import { QRCodeSVG } from 'qrcode.react';

export default function QRCode({ value, size = 176 }) {
  return (
    <div className="qr" role="img" aria-label="QR code to join this room">
      <QRCodeSVG value={value} size={size} level="M" marginSize={2} bgColor="#ffffff" fgColor="#0f1b2d" />
    </div>
  );
}
