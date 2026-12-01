export const DEFAULT_PLAN_STORAGE_OPTIONS = {
  starter: {
    storageTier: 'Standard Local Vault',
    allowedDrivers: ['local'],
    defaultDriver: 'local',
    maxFileSizeMb: 25,
    cdnEnabled: false,
    encryption: 'AES-256 Standard'
  },
  professional: {
    storageTier: 'Managed Cloud + CDN',
    allowedDrivers: ['local', 's3'],
    defaultDriver: 'local',
    maxFileSizeMb: 100,
    cdnEnabled: true,
    encryption: 'AES-256 Managed'
  },
  enterprise: {
    storageTier: 'Dedicated High-Speed S3',
    allowedDrivers: ['local', 's3'],
    defaultDriver: 's3',
    maxFileSizeMb: 500,
    cdnEnabled: true,
    encryption: 'Customer KMS / AES-256'
  },
  government_private: {
    storageTier: 'Isolated Private Vault',
    allowedDrivers: ['local', 's3', 'private_onprem'],
    defaultDriver: 'private_onprem',
    maxFileSizeMb: 2048,
    cdnEnabled: true,
    encryption: 'FIPS 140-3 Private Vault'
  }
};

export const STORAGE_DRIVER_LABELS = {
  local: 'Local Encrypted Disk Storage',
  s3: 'Managed Cloud Object Storage (S3 / CDN)',
  private_onprem: 'Dedicated Private / On-Premise Storage Vault'
};

export function resolvePlanStorageOptions(planCode, metadata = {}) {
  const base = DEFAULT_PLAN_STORAGE_OPTIONS[planCode] || DEFAULT_PLAN_STORAGE_OPTIONS.starter;
  const custom = metadata?.storageOptions || {};
  return {
    storageTier: custom.storageTier || base.storageTier,
    allowedDrivers: Array.isArray(custom.allowedDrivers) && custom.allowedDrivers.length
      ? custom.allowedDrivers
      : base.allowedDrivers,
    defaultDriver: custom.defaultDriver || base.defaultDriver,
    maxFileSizeMb: Number(custom.maxFileSizeMb) || base.maxFileSizeMb,
    cdnEnabled: custom.cdnEnabled !== undefined ? Boolean(custom.cdnEnabled) : base.cdnEnabled,
    encryption: custom.encryption || base.encryption
  };
}
