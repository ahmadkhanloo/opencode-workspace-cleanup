$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.IO;
using System.Runtime.InteropServices;

[ComImport, Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IShellItem {}

[ComImport, Guid("947AAB5F-0A5C-4C13-B4D6-4BF7836FC9F8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IFileOperation {
    void Advise(IProgressSink sink, out uint cookie);
    void Unadvise(uint cookie);
    void SetOperationFlags(uint flags);
    void SetProgressMessage();
    void SetProgressDialog();
    void SetProperties();
    void SetOwnerWindow();
    void ApplyPropertiesToItem();
    void ApplyPropertiesToItems();
    void RenameItem();
    void RenameItems();
    void MoveItem();
    void MoveItems();
    void CopyItem();
    void CopyItems();
    void DeleteItem(IShellItem item, IProgressSink sink);
    void DeleteItems();
    void NewItem();
    void PerformOperations();
    [return: MarshalAs(UnmanagedType.Bool)] bool GetAnyOperationsAborted();
}

[Guid("04B0F1A7-9490-44BC-96E1-4296A31252E2"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
[ComVisible(true)]
public interface IProgressSink {
    [PreserveSig] int StartOperations();
    [PreserveSig] int FinishOperations(int result);
    [PreserveSig] int PreRenameItem(uint flags, IntPtr item, IntPtr name);
    [PreserveSig] int PostRenameItem(uint flags, IntPtr item, IntPtr name, int result, IntPtr created);
    [PreserveSig] int PreMoveItem(uint flags, IntPtr item, IntPtr folder, IntPtr name);
    [PreserveSig] int PostMoveItem(uint flags, IntPtr item, IntPtr folder, IntPtr name, int result, IntPtr created);
    [PreserveSig] int PreCopyItem(uint flags, IntPtr item, IntPtr folder, IntPtr name);
    [PreserveSig] int PostCopyItem(uint flags, IntPtr item, IntPtr folder, IntPtr name, int result, IntPtr created);
    [PreserveSig] int PreDeleteItem(uint flags, IntPtr item);
    [PreserveSig] int PostDeleteItem(uint flags, IntPtr item, int result, IntPtr recycled);
    [PreserveSig] int PreNewItem(uint flags, IntPtr folder, IntPtr name);
    [PreserveSig] int PostNewItem(uint flags, IntPtr folder, IntPtr name, IntPtr template, uint attributes, int result, IntPtr created);
    [PreserveSig] int UpdateProgress(uint total, uint completed);
    [PreserveSig] int ResetTimer();
    [PreserveSig] int PauseTimer();
    [PreserveSig] int ResumeTimer();
}

[ComVisible(true), ClassInterface(ClassInterfaceType.None)]
public sealed class RecycleProgress : IProgressSink {
    public bool Recycled { get; private set; }
    public int StartOperations() { return 0; }
    public int FinishOperations(int result) { return 0; }
    public int PreRenameItem(uint f, IntPtr i, IntPtr n) { return 0; }
    public int PostRenameItem(uint f, IntPtr i, IntPtr n, int r, IntPtr c) { return 0; }
    public int PreMoveItem(uint f, IntPtr i, IntPtr d, IntPtr n) { return 0; }
    public int PostMoveItem(uint f, IntPtr i, IntPtr d, IntPtr n, int r, IntPtr c) { return 0; }
    public int PreCopyItem(uint f, IntPtr i, IntPtr d, IntPtr n) { return 0; }
    public int PostCopyItem(uint f, IntPtr i, IntPtr d, IntPtr n, int r, IntPtr c) { return 0; }
    public int PreDeleteItem(uint flags, IntPtr item) {
        const uint recycleIfPossible = 0x80;
        return (flags & recycleIfPossible) != 0 ? 0 : unchecked((int)0x80004004);
    }
    public int PostDeleteItem(uint flags, IntPtr item, int result, IntPtr recycled) {
        Recycled = result >= 0 && recycled != IntPtr.Zero;
        return 0;
    }
    public int PreNewItem(uint f, IntPtr d, IntPtr n) { return 0; }
    public int PostNewItem(uint f, IntPtr d, IntPtr n, IntPtr t, uint a, int r, IntPtr c) { return 0; }
    public int UpdateProgress(uint t, uint c) { return 0; }
    public int ResetTimer() { return 0; }
    public int PauseTimer() { return 0; }
    public int ResumeTimer() { return 0; }
}

public static class WorkspaceRecycleBin {
    [DllImport("shell32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern int SHCreateItemFromParsingName(
        string path, IntPtr context, ref Guid iid, out IShellItem item);

    public static void Recycle(string path) {
        if (!File.Exists(path) || (File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0)
            throw new IOException("Recycle Bin requires a regular file.");
        Guid shellItem = new Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE");
        Guid fileOperation = new Guid("3AD05575-8857-4850-9277-11B85BDB8E09");
        IShellItem item;
        Marshal.ThrowExceptionForHR(SHCreateItemFromParsingName(path, IntPtr.Zero, ref shellItem, out item));
        try {
            IFileOperation operation = (IFileOperation)Activator.CreateInstance(Type.GetTypeFromCLSID(fileOperation));
            try {
                const uint silent = 0x0004;
                const uint noConfirmation = 0x0010;
                const uint allowUndo = 0x0040;
                const uint noErrorUi = 0x0400;
                const uint noConnectedElements = 0x2000;
                const uint recycleOnDelete = 0x00080000;
                const uint earlyFailure = 0x00100000;
                operation.SetOperationFlags(silent | noConfirmation | allowUndo | noErrorUi |
                    noConnectedElements | recycleOnDelete | earlyFailure);
                var progress = new RecycleProgress();
                operation.DeleteItem(item, progress);
                operation.PerformOperations();
                if (operation.GetAnyOperationsAborted() || !progress.Recycled || File.Exists(path))
                    throw new IOException("Windows did not confirm moving the file to the Recycle Bin.");
            } finally { Marshal.ReleaseComObject(operation); }
        } finally { Marshal.ReleaseComObject(item); }
    }
}
"@
[WorkspaceRecycleBin]::Recycle($env:WORKSPACE_CLEANUP_RECYCLE_PATH)

