$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$jobId = 0
try {
    $request = [Console]::In.ReadToEnd() | ConvertFrom-Json
    Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;

public static class StoreFrontSpooler
{
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct Document
    {
        public string Name;
        public string Output;
        public string DataType;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JobInfo
    {
        public uint Id;
        public IntPtr Printer, Machine, User, Document, DataType, StatusText;
        public uint Status;
    }

    [DllImport("winspool.drv", EntryPoint = "OpenPrinterW", CharSet = CharSet.Unicode, SetLastError = true, ExactSpelling = true)]
    private static extern bool OpenPrinter(string name, out IntPtr printer, IntPtr defaults);
    [DllImport("winspool.drv", SetLastError = true, ExactSpelling = true)]
    private static extern bool ClosePrinter(IntPtr printer);
    [DllImport("winspool.drv", EntryPoint = "GetPrinterW", SetLastError = true, ExactSpelling = true)]
    private static extern bool GetPrinter(IntPtr printer, uint level, out uint status, uint size, out uint needed);
    [DllImport("winspool.drv", EntryPoint = "GetJobW", SetLastError = true, ExactSpelling = true)]
    private static extern bool GetJob(IntPtr printer, uint id, uint level, IntPtr buffer, uint size, out uint needed);
    [DllImport("winspool.drv", EntryPoint = "SetJobW", SetLastError = true, ExactSpelling = true)]
    private static extern bool SetJob(IntPtr printer, uint id, uint level, IntPtr job, uint command);
    [DllImport("winspool.drv", EntryPoint = "StartDocPrinterW", CharSet = CharSet.Unicode, SetLastError = true, ExactSpelling = true)]
    private static extern uint StartDocPrinter(IntPtr printer, uint level, ref Document document);
    [DllImport("winspool.drv", SetLastError = true, ExactSpelling = true)]
    private static extern bool StartPagePrinter(IntPtr printer);
    [DllImport("winspool.drv", SetLastError = true, ExactSpelling = true)]
    private static extern bool WritePrinter(IntPtr printer, byte[] bytes, int count, out int written);
    [DllImport("winspool.drv", SetLastError = true, ExactSpelling = true)]
    private static extern bool EndPagePrinter(IntPtr printer);
    [DllImport("winspool.drv", SetLastError = true, ExactSpelling = true)]
    private static extern bool EndDocPrinter(IntPtr printer);
    [DllImport("winspool.drv", SetLastError = true, ExactSpelling = true)]
    private static extern bool AbortPrinter(IntPtr printer);

    private static Exception Error(string operation)
    {
        return new InvalidOperationException(operation + ": " + new Win32Exception(Marshal.GetLastWin32Error()).Message);
    }

    public static string PrinterProblem(IntPtr printer)
    {
        uint status, needed;
        if (!GetPrinter(printer, 6, out status, 4, out needed)) return null;
        if ((status & 0x10) != 0) return "Printer is out of paper. Load a roll and close the cover.";
        if ((status & (0x80 | 0x1000)) != 0) return "Printer is offline. Check its power and connection.";
        if ((status & 0x8) != 0) return "Printer reports a paper jam.";
        if ((status & 0x400000) != 0) return "Close the printer cover.";
        if ((status & 0x1) != 0) return "The Windows printer queue is paused.";
        if ((status & (0x2 | 0x40 | 0x100000)) != 0) return "The printer needs attention. Check the Windows print queue.";
        return null;
    }

    private static JobInfo? FindJob(IntPtr printer, uint id, string document)
    {
        uint needed;
        GetJob(printer, id, 1, IntPtr.Zero, 0, out needed);
        if (needed == 0)
        {
            int error = Marshal.GetLastWin32Error();
            if (error == 2 || error == 87 || error == 1168) return null;
            throw Error("Could not inspect the previous Windows print job");
        }
        IntPtr buffer = Marshal.AllocHGlobal((int)needed);
        try
        {
            if (!GetJob(printer, id, 1, buffer, needed, out needed))
            {
                int error = Marshal.GetLastWin32Error();
                if (error == 2 || error == 87 || error == 1168) return null;
                throw Error("Could not inspect the Windows print job");
            }
            JobInfo info = (JobInfo)Marshal.PtrToStructure(buffer, typeof(JobInfo));
            return Marshal.PtrToStringUni(info.Document) == document ? (JobInfo?)info : null;
        }
        finally { Marshal.FreeHGlobal(buffer); }
    }

    public static void ClearPrevious(string queue, uint id, string document)
    {
        IntPtr printer;
        if (!OpenPrinter(queue, out printer, IntPtr.Zero)) throw Error("Could not open the previous Windows printer queue");
        try
        {
            JobInfo? job = FindJob(printer, id, document);
            if (!job.HasValue || (job.Value.Status & (0x80 | 0x1000)) != 0) return;
            if ((job.Value.Status & 0x10) != 0 && (job.Value.Status & (0x2 | 0x20 | 0x40 | 0x200)) == 0 && PrinterProblem(printer) == null)
                throw new InvalidOperationException("The previous job is still printing. Check the printer before reprinting.");
            if (!SetJob(printer, id, 0, IntPtr.Zero, 5) && FindJob(printer, id, document).HasValue)
                throw Error("Could not remove the previous Windows print job");
        }
        finally { ClosePrinter(printer); }
    }

    public static string Send(string queue, string name, byte[] bytes, out uint jobId)
    {
        jobId = 0;
        IntPtr printer;
        if (!OpenPrinter(queue, out printer, IntPtr.Zero)) throw Error("Could not open the selected Windows printer");
        try
        {
            string problem = PrinterProblem(printer);
            if (problem != null) throw new InvalidOperationException(problem);

            Document document = new Document { Name = name, DataType = "RAW" };
            jobId = StartDocPrinter(printer, 1, ref document);
            if (jobId == 0) throw Error("Could not start a RAW print job");

            bool submitted = false;
            try
            {
                int written;
                if (!StartPagePrinter(printer)) throw Error("Could not start the printer page");
                if (!WritePrinter(printer, bytes, bytes.Length, out written) || written != bytes.Length)
                    throw Error("Windows did not accept the complete printer job");
                if (!EndPagePrinter(printer) || !EndDocPrinter(printer)) throw Error("Could not finish the printer job");
                submitted = true;
            }
            finally { if (!submitted) AbortPrinter(printer); }

            System.Threading.Thread.Sleep(300);
            JobInfo? job = FindJob(printer, jobId, name);
            if (job.HasValue)
            {
                if ((job.Value.Status & 0x40) != 0) return "Printer is out of paper. Load a roll and close the cover.";
                if ((job.Value.Status & 0x20) != 0) return "Printer is offline. Check its power and connection.";
                if ((job.Value.Status & (0x1 | 0x2 | 0x200)) != 0) return "The Windows print job needs attention.";
                return PrinterProblem(printer);
            }
            return null;
        }
        finally { ClosePrinter(printer); }
    }
}
'@
    if ($request.previous) {
        [StoreFrontSpooler]::ClearPrevious($request.previous.queue, $request.previous.id, $request.previous.document)
    }
    $problem = [StoreFrontSpooler]::Send($request.queue, $request.document, [Convert]::FromBase64String($request.bytes), [ref] $jobId)
    if ($request.drawer -and $problem) {
        [StoreFrontSpooler]::ClearPrevious($request.queue, $jobId, $request.document)
    }
    @{ ok = (-not $problem); error = $problem; id = $jobId } | ConvertTo-Json -Compress
}
catch {
    @{ ok = $false; error = $_.Exception.GetBaseException().Message; id = $jobId } | ConvertTo-Json -Compress
}
