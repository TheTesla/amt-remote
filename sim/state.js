const record = (time, bytes) => {
  const b = Buffer.alloc(21);
  b.writeUInt32LE(time, 0);
  Buffer.from(bytes).copy(b, 4);
  return b.toString('base64');
};

const memory = (slot, i) => ({ BankLabel: slot, Capacity: '8589934592', CreationClassName: 'CIM_PhysicalMemory', Manufacturer: 'Samsung', MemoryType: '24', PartNumber: 'M391B1G73BH0-YK0  ', SerialNumber: `SIM${i}`, Speed: '0' });

/** Field names and quirks follow answers of a real AMT 9.1.1 board; serial numbers are invented. */
export const defaultState = () => ({
  AMT_RedirectionService: { CreationClassName: 'AMT_RedirectionService', ElementName: 'Intel(r) AMT Redirection Service', EnabledState: '32771', ListenerEnabled: 'true', Name: 'Intel(r) AMT Redirection Service', SystemCreationClassName: 'CIM_ComputerSystem', SystemName: 'Intel(r) AMT' },
  CIM_KVMRedirectionSAP: { CreationClassName: 'CIM_KVMRedirectionSAP', ElementName: 'KVM Redirection Service Access Point', EnabledState: '3', KVMProtocol: '4', Name: 'KVM Redirection Service Access Point', RequestedState: '5', SystemCreationClassName: 'CIM_ComputerSystem', SystemName: 'ManagedSystem' },
  IPS_KVMRedirectionSettingData: { DefaultScreen: '0', ElementName: 'Intel(r) KVM Redirection Settings', EnabledByMEBx: 'true', InstanceID: 'Intel(r) KVM Redirection Settings', Is5900PortEnabled: 'false', OptInPolicy: 'true', OptInPolicyTimeout: '300', RFBPassword: '', SessionTimeout: '3' },
  IPS_OptInService: { CanModifyOptInPolicy: '1', CreationClassName: 'IPS_OptInService', ElementName: 'Intel(r) AMT OptIn Service', Name: 'Intel(r) AMT OptIn Service', OptInCodeTimeout: '120', OptInDisplayTimeout: '300', OptInRequired: '1', OptInState: '0', SystemCreationClassName: 'CIM_ComputerSystem', SystemName: 'Intel(r) AMT' },
  AMT_BootSettingData: { BIOSPause: 'false', BIOSSetup: 'false', BootMediaIndex: '0', ConfigurationDataReset: 'false', ElementName: 'Intel(r) AMT Boot Configuration Settings', EnforceSecureBoot: 'false', FirmwareVerbosity: '0', ForcedProgressEvents: 'false', IDERBootDevice: '0', InstanceID: 'Intel(r) AMT:BootSettingData 0', LockKeyboard: 'false', LockPowerButton: 'false', LockResetButton: 'false', LockSleepButton: 'false', OwningEntity: 'Intel(r) AMT', ReflashBIOS: 'false', UseIDER: 'false', UseSOL: 'false', UseSafeMode: 'false', UserPasswordBypass: 'false' },
  AMT_BootCapabilities: { BIOSSetup: 'true', IDER: 'true', SOL: 'true' },
  AMT_GeneralSettings: { HostName: '', DomainName: '', InstanceID: 'Intel(r) AMT: General Settings' },
  CIM_ServiceAvailableToElement: [{ AvailableRequestedPowerStates: ['5', '8', '10', '11'], PowerState: '2' }],
  CIM_SoftwareIdentity: [{ InstanceID: 'Flash', VersionString: '9.1.1' }, { InstanceID: 'AMT', VersionString: '9.1.1' }, { InstanceID: 'Build Number', VersionString: '1000' }],
  CIM_Chassis: { Manufacturer: 'Simulator', Model: 'Haswell-PC', SerialNumber: 'SIM-0001', Version: '1' },
  CIM_Card: { Manufacturer: 'Simulator', Model: 'Q87-SIM', SerialNumber: 'SIM-0002', Version: '1.01 ' },
  CIM_BIOSElement: { Manufacturer: 'American Megatrends Inc.', ReleaseDate: { Datetime: '2015-04-13T00:00:00Z' }, Version: '2.2a' },
  CIM_Chip: [{ ElementName: 'Managed System Processor Chip', Manufacturer: 'Intel', Tag: 'CPU 0', Version: 'Intel(R) Core(TM) i7-4770 CPU @ 3.40GHz' }, { ElementName: 'Managed System Memory Chip' }],
  CIM_Processor: [{ DeviceID: 'CPU 0', CurrentClockSpeed: '3400', MaxClockSpeed: '3900', Stepping: '3' }],
  CIM_PhysicalMemory: ['P0_Node0_Channel0_Dimm0', 'P0_Node0_Channel0_Dimm1', 'P0_Node0_Channel1_Dimm0', 'P0_Node0_Channel1_Dimm1'].map(memory),
  CIM_MediaAccessDevice: [{ DeviceID: 'MEDIA DEV 0', MaxMediaSize: '512110190' }],
  CIM_PhysicalPackage: [{ CreationClassName: 'CIM_Card', Model: 'Q87-SIM' }, { CreationClassName: 'CIM_PhysicalPackage', ElementName: 'Managed System Storage Media Package', Model: 'SIM SSD 512GB', SerialNumber: 'SIM-0003' }],
  log: [ // newest first, like the device
    record(1767225720, [0xff, 192, 111, 0, 104, 2, 255, 38, 0, 170, 48, 2, 0, 0, 0, 0, 0]),
    record(1767225660, [0xff, 15, 111, 0, 104, 16, 255, 34, 0, 64, 1, 0, 0, 0, 0, 0, 0]),
    record(1767225600, [0xff, 15, 111, 2, 104, 16, 255, 34, 0, 64, 19, 0, 0, 0, 0, 0, 0]),
  ],
});
