export const MAX_OFFICE_EXPANDED_BYTES=1024**3;
export const MAX_DOCUMENT_TEXT_BYTES=64*1024**2;
export const MAX_STREAMED_OFFICE_BYTES=512*1024**2;
export const LEGACY_OFFICE_BYTES=50*1024**2;
export function officeUploadCeiling(name:string){return /\.(?:docx|pptx|pdf|xlsx|xlsm|csv)$/i.test(name)?MAX_STREAMED_OFFICE_BYTES:LEGACY_OFFICE_BYTES;}
