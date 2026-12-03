$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
$request = [Console]::In.ReadToEnd() | ConvertFrom-Json
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class FlowInternet {
    [StructLayout(LayoutKind.Sequential)] struct List {
        public int size; public IntPtr connection; public int count; public int error; public IntPtr options;
    }
    [DllImport("wininet.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern bool InternetQueryOptionW(IntPtr h, int option, ref List list, ref int size);
    [DllImport("wininet.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern bool InternetSetOptionW(IntPtr h, int option, IntPtr buffer, int size);
    [DllImport("kernel32.dll")] static extern IntPtr GlobalFree(IntPtr value);
    static int stride = IntPtr.Size == 8 ? 16 : 8;
    static int unionOffset = IntPtr.Size == 8 ? 8 : 4;
    public static Dictionary<string,object> Read() {
        IntPtr p = Marshal.AllocHGlobal(stride * 4);
        try {
            for(int i=0;i<stride*4;i++) Marshal.WriteByte(p,i,0);
            for(int i=0;i<4;i++) Marshal.WriteInt32(p,i*stride,i+1);
            List list = new List {size=Marshal.SizeOf(typeof(List)),count=4,options=p}; int size=list.size;
            if(!InternetQueryOptionW(IntPtr.Zero,75,ref list,ref size)) throw new Exception("InternetQueryOption: "+Marshal.GetLastWin32Error());
            var result = new Dictionary<string,object>();
            result["flags"] = Marshal.ReadInt32(p,unionOffset);
            string[] names={"server","bypass","pac"};
            for(int i=1;i<4;i++) { IntPtr value=Marshal.ReadIntPtr(p,i*stride+unionOffset); result[names[i-1]]=value==IntPtr.Zero?"":Marshal.PtrToStringUni(value); if(value!=IntPtr.Zero) GlobalFree(value); }
            return result;
        } finally { Marshal.FreeHGlobal(p); }
    }
    public static void Write(int flags,string server,string bypass,string pac) {
        IntPtr p=Marshal.AllocHGlobal(stride*4); IntPtr listPtr=IntPtr.Zero; IntPtr[] values=new IntPtr[3];
        try {
            for(int i=0;i<stride*4;i++) Marshal.WriteByte(p,i,0);
            for(int i=0;i<4;i++) Marshal.WriteInt32(p,i*stride,i+1);
            Marshal.WriteInt32(p,unionOffset,flags);
            string[] strings={server,bypass,pac};
            for(int i=0;i<3;i++) { values[i]=Marshal.StringToHGlobalUni(strings[i]??""); Marshal.WriteIntPtr(p,(i+1)*stride+unionOffset,values[i]); }
            List list=new List {size=Marshal.SizeOf(typeof(List)),count=4,options=p}; listPtr=Marshal.AllocHGlobal(list.size); Marshal.StructureToPtr(list,listPtr,false);
            if(!InternetSetOptionW(IntPtr.Zero,75,listPtr,list.size)) throw new Exception("InternetSetOption: "+Marshal.GetLastWin32Error());
            InternetSetOptionW(IntPtr.Zero,39,IntPtr.Zero,0); InternetSetOptionW(IntPtr.Zero,37,IntPtr.Zero,0);
        } finally { foreach(IntPtr value in values) if(value!=IntPtr.Zero) Marshal.FreeHGlobal(value); if(listPtr!=IntPtr.Zero) Marshal.FreeHGlobal(listPtr); Marshal.FreeHGlobal(p); }
    }
}
'@
if ($request.action -eq 'get') { [FlowInternet]::Read() | ConvertTo-Json -Compress }
elseif ($request.action -eq 'set') {
    [FlowInternet]::Write([int]$request.value.flags, [string]$request.value.server, [string]$request.value.bypass, [string]$request.value.pac)
    [FlowInternet]::Read() | ConvertTo-Json -Compress
} else { throw 'Unknown action' }
